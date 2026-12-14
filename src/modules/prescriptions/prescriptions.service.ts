import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq, ilike, ne, or, sql } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { FieldCipher } from '../../common/crypto';
import { todayInDhaka } from '../../common/time';
import { DatabaseService, type Tx } from '../../database/database.service';
import { chambers, doctorMedicines, doctors, organizations, patients, prescriptions, serials, sessions } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { PatientsService } from '../patients/patients.service';
import { onlyOwnSessions } from '../scheduling/scheduling.service';
import { draftContentSchema, emptyContent, finalizeProblem, prescriptionContentSchema, type PrescriptionContent } from './prescription.content';

type Row = typeof prescriptions.$inferSelect;

/**
 * E-prescriptions. Only the doctor writes, and only their own; drafts are visible to that
 * doctor alone. Finalized prescriptions are locked and readable by the organization's desk
 * (so the assistant can print one). Content is encrypted before it reaches the database and
 * never goes into audit meta, logs or SMS.
 */
@Injectable()
export class PrescriptionsService {
  private cipherInstance: FieldCipher | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly patients: PatientsService,
    private readonly config: ConfigService,
  ) {}

  private get cipher() {
    if (!this.cipherInstance) {
      try {
        this.cipherInstance = new FieldCipher(this.config.get<string>('CLINICAL_DATA_KEY'));
      } catch {
        throw new ServiceUnavailableException('Prescriptions are not set up on this server yet. Ask Chamberline support.');
      }
    }
    return this.cipherInstance;
  }

  private seal(id: string, content: PrescriptionContent) {
    return this.cipher.encrypt(JSON.stringify(content), id);
  }

  private open(row: Pick<Row, 'id' | 'contentEnc'>): PrescriptionContent {
    return draftContentSchema.parse(JSON.parse(this.cipher.decrypt(row.contentEnc, row.id)));
  }

  private requireDoctor(org: OrgContext) {
    if (!org.doctorId) throw new ForbiddenException('Only a doctor can write prescriptions');
    return org.doctorId;
  }

  private canRead(org: OrgContext, row: Row) {
    if (row.status === 'draft' || row.status === 'discarded') return row.doctorId === org.doctorId;
    if (onlyOwnSessions(org)) return row.doctorId === org.doctorId;
    return true;
  }

  private async load(tx: Tx, org: OrgContext, id: string) {
    const [row] = await tx.select().from(prescriptions).where(eq(prescriptions.id, id));
    if (!row || !this.canRead(org, row)) throw new NotFoundException('Prescription not found');
    return row;
  }

  private async loadOwnDraft(tx: Tx, org: OrgContext, id: string) {
    const doctorId = this.requireDoctor(org);
    const row = await this.load(tx, org, id);
    if (row.doctorId !== doctorId) throw new ForbiddenException('Only the doctor who wrote this prescription can change it');
    if (row.status !== 'draft') throw new ConflictException('This prescription is finalized. Amend it to make changes.');
    return row;
  }

  /** The full prescription with everything a printout needs. */
  private async present(tx: Tx, row: Row) {
    const [p] = await tx
      .select({ id: patients.id, name: patients.name, phone: patients.phone, ageYears: patients.ageYears, sex: patients.sex })
      .from(patients)
      .where(eq(patients.id, row.patientId));
    const [doctor] = await tx
      .select({ id: doctors.id, name: doctors.name, specialty: doctors.specialty, qualifications: doctors.qualifications, bmdcNumber: doctors.bmdcNumber })
      .from(doctors)
      .where(eq(doctors.id, row.doctorId));
    const [org] = await tx
      .select({ name: organizations.name, address: organizations.address, area: organizations.area, phone: organizations.phone })
      .from(organizations)
      .where(eq(organizations.id, row.orgId));
    const [visit] = row.serialId
      ? await tx
          .select({ number: serials.number, date: sessions.date, sessionId: sessions.id, chamberName: chambers.name, chamberRoom: chambers.room, chamberAddress: chambers.address })
          .from(serials)
          .innerJoin(sessions, eq(sessions.id, serials.sessionId))
          .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
          .where(eq(serials.id, row.serialId))
      : [];
    const [next] = await tx
      .select({ id: prescriptions.id, status: prescriptions.status })
      .from(prescriptions)
      .where(and(eq(prescriptions.supersedesId, row.id), ne(prescriptions.status, 'discarded')));
    return {
      id: row.id,
      status: row.status,
      version: row.version,
      supersedesId: row.supersedesId,
      amendment: next ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      finalizedAt: row.finalizedAt,
      date: visit?.date ?? todayInDhaka(row.finalizedAt ?? row.createdAt),
      serial: visit ? { id: row.serialId, number: visit.number, sessionId: visit.sessionId } : null,
      patient: p,
      doctor,
      place: { organization: org.name, address: org.address, area: org.area, phone: org.phone, chamber: visit?.chamberName ?? null, room: visit?.chamberRoom ?? null, chamberAddress: visit?.chamberAddress ?? null },
      content: this.open(row),
    };
  }

  async get(org: OrgContext, userId: string, id: string) {
    return this.db.tenant(org.id, async (tx) => {
      const row = await this.load(tx, org, id);
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'prescription.view', entity: 'prescription', entityId: id });
      return this.present(tx, row);
    });
  }

  /** Prescriptions in a patient's record, newest first, with a one-line summary each. */
  listForPatient(org: OrgContext, patientId: string) {
    return this.db.tenant(org.id, async (tx) => {
      const rows = await tx
        .select({ row: prescriptions, doctorName: doctors.name, date: sessions.date, serialNumber: serials.number })
        .from(prescriptions)
        .innerJoin(doctors, eq(doctors.id, prescriptions.doctorId))
        .leftJoin(serials, eq(serials.id, prescriptions.serialId))
        .leftJoin(sessions, eq(sessions.id, serials.sessionId))
        .where(and(eq(prescriptions.patientId, patientId), ne(prescriptions.status, 'discarded')))
        .orderBy(desc(prescriptions.createdAt));
      return rows
        .filter((r) => this.canRead(org, r.row))
        .map(({ row, doctorName, date, serialNumber }) => {
          const c = this.open(row);
          return {
            id: row.id,
            status: row.status,
            version: row.version,
            date: date ?? todayInDhaka(row.finalizedAt ?? row.createdAt),
            serialNumber,
            doctorId: row.doctorId,
            doctorName,
            finalizedAt: row.finalizedAt,
            diagnosis: c.diagnosis,
            medicineCount: c.medicines.length,
            testCount: c.tests.length,
          };
        });
    });
  }

  /** The prescription written during a serial, if any, so the desk can open or print it. */
  forSerial(org: OrgContext, serialId: string) {
    return this.db.tenant(org.id, async (tx) => {
      const rows = await tx
        .select()
        .from(prescriptions)
        .where(and(eq(prescriptions.serialId, serialId), ne(prescriptions.status, 'discarded')))
        .orderBy(desc(prescriptions.version));
      const row = rows.find((r) => this.canRead(org, r));
      return row ? { id: row.id, status: row.status, version: row.version } : null;
    });
  }

  /**
   * Starts a draft. Needs the patient's consent on record. Opening a prescription for a serial
   * that already has this doctor's draft returns that draft instead of a second one.
   */
  async create(org: OrgContext, userId: string, input: { patientId: string; serialId?: string | null; content?: PrescriptionContent }) {
    const doctorId = this.requireDoctor(org);
    return this.db.tenant(org.id, async (tx) => {
      const [patient] = await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, input.patientId));
      if (!patient) throw new NotFoundException('Patient not found');
      if (input.serialId) {
        const [s] = await tx
          .select({ patientId: serials.patientId, doctorId: sessions.doctorId })
          .from(serials)
          .innerJoin(sessions, eq(sessions.id, serials.sessionId))
          .where(eq(serials.id, input.serialId));
        if (!s || s.patientId !== input.patientId) throw new NotFoundException('Serial not found for this patient');
        if (s.doctorId !== doctorId) throw new ForbiddenException('This serial is in another doctor’s sitting');
        const [draft] = await tx
          .select()
          .from(prescriptions)
          .where(and(eq(prescriptions.serialId, input.serialId), eq(prescriptions.doctorId, doctorId), eq(prescriptions.status, 'draft')));
        if (draft) return this.present(tx, draft);
      }
      if (!(await this.patients.activeConsent(tx, input.patientId))) {
        throw new ConflictException({ message: 'Record the patient’s consent before writing a prescription', code: 'consent_required' });
      }
      const id = randomUUID();
      const [row] = await tx
        .insert(prescriptions)
        .values({ id, orgId: org.id, patientId: input.patientId, doctorId, serialId: input.serialId ?? null, contentEnc: this.seal(id, input.content ?? emptyContent()), createdBy: userId })
        .returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'prescription.create', entity: 'prescription', entityId: id });
      return this.present(tx, row);
    });
  }

  /** Saves the draft (autosave from the writer). */
  update(org: OrgContext, userId: string, id: string, content: PrescriptionContent) {
    return this.db.tenant(org.id, async (tx) => {
      await this.loadOwnDraft(tx, org, id);
      const [row] = await tx.update(prescriptions).set({ contentEnc: this.seal(id, content), updatedAt: new Date() }).where(eq(prescriptions.id, id)).returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'prescription.update', entity: 'prescription', entityId: id });
      return this.present(tx, row);
    });
  }

  /** Locks the prescription. An amendment that is finalized replaces the version it amends. */
  async finalize(org: OrgContext, userId: string, id: string, content?: PrescriptionContent) {
    const result = await this.db.tenant(org.id, async (tx) => {
      const current = await this.loadOwnDraft(tx, org, id);
      const checked = prescriptionContentSchema.safeParse(content ?? this.open(current));
      if (!checked.success) {
        throw new BadRequestException({
          message: checked.error.issues[0]?.message ?? 'Some fields need fixing',
          fields: checked.error.issues.map((i) => ({ path: `content.${i.path.join('.')}`, message: i.message })),
        });
      }
      const final = checked.data;
      const problem = finalizeProblem(final);
      if (problem) throw new ConflictException(problem);
      const now = new Date();
      const [row] = await tx
        .update(prescriptions)
        .set({ status: 'final', contentEnc: this.seal(id, final), finalizedAt: now, updatedAt: now })
        .where(eq(prescriptions.id, id))
        .returning();
      if (row.supersedesId) {
        await tx.update(prescriptions).set({ status: 'superseded', updatedAt: now }).where(eq(prescriptions.id, row.supersedesId));
      }
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'prescription.finalize', entity: 'prescription', entityId: id, meta: { version: row.version } });
      return { view: await this.present(tx, row), medicines: final.medicines, doctorId: row.doctorId };
    });
    await this.learnMedicines(result.doctorId, result.medicines);
    return result.view;
  }

  /** Opens a new draft version of a finalized prescription. The old one stays valid until the new one is finalized. */
  amend(org: OrgContext, userId: string, id: string) {
    const doctorId = this.requireDoctor(org);
    return this.db.tenant(org.id, async (tx) => {
      const base = await this.load(tx, org, id);
      if (base.doctorId !== doctorId) throw new ForbiddenException('Only the doctor who wrote this prescription can amend it');
      if (base.status !== 'final') throw new ConflictException('Only the current finalized version can be amended');
      const [existing] = await tx.select().from(prescriptions).where(eq(prescriptions.supersedesId, id));
      if (existing?.status === 'draft') return this.present(tx, existing);
      const content = this.open(base);
      let row: Row;
      if (existing) {
        // A discarded amendment is reopened rather than a second row (supersedes_id is unique).
        [row] = await tx
          .update(prescriptions)
          .set({ status: 'draft', contentEnc: this.seal(existing.id, content), updatedAt: new Date() })
          .where(eq(prescriptions.id, existing.id))
          .returning();
      } else {
        const newId = randomUUID();
        [row] = await tx
          .insert(prescriptions)
          .values({
            id: newId,
            orgId: org.id,
            patientId: base.patientId,
            doctorId,
            serialId: base.serialId,
            version: base.version + 1,
            supersedesId: base.id,
            contentEnc: this.seal(newId, content),
            createdBy: userId,
          })
          .returning();
      }
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'prescription.amend', entity: 'prescription', entityId: row.id, meta: { supersedes: id } });
      return this.present(tx, row);
    });
  }

  discard(org: OrgContext, userId: string, id: string) {
    return this.db.tenant(org.id, async (tx) => {
      await this.loadOwnDraft(tx, org, id);
      await tx.update(prescriptions).set({ status: 'discarded', updatedAt: new Date() }).where(eq(prescriptions.id, id));
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'prescription.discard', entity: 'prescription', entityId: id });
      return { ok: true };
    });
  }

  // ---------- The doctor's medicine shortlist ----------

  /**
   * Remembers what this doctor prescribes so the next prescription autocompletes it.
   * System role: doctor_medicines is a per-doctor table outside any organization (no patient data),
   * and every query here is pinned to the calling doctor's id.
   */
  private async learnMedicines(doctorId: string, medicines: PrescriptionContent['medicines']) {
    for (const m of medicines) {
      await this.db.system
        .insert(doctorMedicines)
        .values({ doctorId, form: m.form, name: m.name, strength: m.strength, dose: m.dose, timing: m.timing, durationDays: m.durationDays ?? null })
        .onConflictDoUpdate({
          target: [doctorMedicines.doctorId, doctorMedicines.name, doctorMedicines.strength],
          set: { form: m.form, dose: m.dose, timing: m.timing, durationDays: m.durationDays ?? null, useCount: sql`${doctorMedicines.useCount} + 1`, lastUsedAt: new Date() },
        });
    }
  }

  /** System role, pinned to the caller's own doctor id (see learnMedicines). */
  medicines(org: OrgContext, q: string) {
    const doctorId = this.requireDoctor(org);
    const term = `%${q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db.system
      .select({ form: doctorMedicines.form, name: doctorMedicines.name, strength: doctorMedicines.strength, dose: doctorMedicines.dose, timing: doctorMedicines.timing, durationDays: doctorMedicines.durationDays })
      .from(doctorMedicines)
      .where(and(eq(doctorMedicines.doctorId, doctorId), q.trim() ? or(ilike(doctorMedicines.name, term)) : undefined))
      .orderBy(desc(doctorMedicines.useCount), desc(doctorMedicines.lastUsedAt))
      .limit(12);
  }
}
