import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { addDays, todayInDhaka } from '../../common/time';
import { DatabaseService, type Tx } from '../../database/database.service';
import { chambers, consents, doctors, patients, serials, sessions } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { onlyOwnSessions } from '../scheduling/scheduling.service';
import { clockAfter } from '../queue/queue.service';

/** The privacy notice a patient agrees to before any clinical record is kept. Bump when the text changes. */
export const CONSENT_NOTICE_VERSION = '2026-12-v1';

export interface PatientInput {
  name: string;
  phone?: string | null;
  ageYears?: number | null;
  sex?: 'female' | 'male' | 'other' | null;
}

export interface PatientListQuery {
  q?: string;
  doctorId?: string;
  page: number;
  pageSize: number;
}

/** Escapes % and _ so a search for "50%" means the text, not a pattern. */
/** Fully qualified, so correlated subqueries never see an ambiguous "id". */
const PATIENT_ID = sql.raw('"patients"."id"');

const like = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Matches a patient by name, or by phone however it was typed (01712..., 8801712..., +8801712...). */
function searchFilter(q: string): SQL | undefined {
  const term = q.trim();
  if (!term) return undefined;
  const digits = term.replace(/\D/g, '').replace(/^(88)?0/, '');
  return or(ilike(patients.name, like(term)), digits.length >= 4 ? ilike(patients.phone, like(digits)) : undefined);
}

/**
 * Patients belong to the organization that registered them (row-level security keeps every
 * read inside it). A user who is only a doctor here sees only patients who took a serial with them.
 */
@Injectable()
export class PatientsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** Doctor-only members are limited to their own patients; others may filter by doctor. */
  private doctorScope(org: OrgContext, doctorId?: string) {
    return onlyOwnSessions(org) ? org.doctorId! : doctorId;
  }

  private seenBy(doctorId: string) {
    return sql`exists (select 1 from ${serials} s join ${sessions} se on se.id = s.session_id where s.patient_id = ${PATIENT_ID} and se.doctor_id = ${doctorId})`;
  }

  async list(org: OrgContext, q: PatientListQuery) {
    const doctorId = this.doctorScope(org, q.doctorId);
    const where = and(searchFilter(q.q ?? ''), doctorId ? this.seenBy(doctorId) : undefined);
    return this.db.tenant(org.id, async (tx) => {
      const [{ total }] = await tx.select({ total: sql<number>`count(*)::int` }).from(patients).where(where);
      const last = sql`lateral (
        select se.date, se.start_time, s.number, s.status, d.id as doctor_id, d.name as doctor_name
        from ${serials} s
        join ${sessions} se on se.id = s.session_id
        join ${doctors} d on d.id = se.doctor_id
        where s.patient_id = ${PATIENT_ID} and s.status <> 'cancelled'
        order by se.date desc, s.created_at desc
        limit 1
      )`;
      const rows = await tx
        .select({
          id: patients.id,
          name: patients.name,
          phone: patients.phone,
          ageYears: patients.ageYears,
          sex: patients.sex,
          createdAt: patients.createdAt,
          visits: sql<number>`(select count(*)::int from ${serials} s where s.patient_id = ${PATIENT_ID} and s.status = 'done')`,
          lastDate: sql<string | null>`lv.date`,
          lastNumber: sql<number | null>`lv.number`,
          lastStatus: sql<string | null>`lv.status`,
          lastDoctorId: sql<string | null>`lv.doctor_id`,
          lastDoctorName: sql<string | null>`lv.doctor_name`,
        })
        .from(patients)
        .leftJoin(sql`${last} lv`, sql`true`)
        .where(where)
        .orderBy(sql`coalesce(lv.date, (${patients.createdAt} at time zone 'Asia/Dhaka')::date) desc`, asc(patients.name))
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize);
      return {
        total,
        page: q.page,
        pageSize: q.pageSize,
        items: rows.map(({ lastDate, lastNumber, lastStatus, lastDoctorId, lastDoctorName, ...p }) => ({
          ...p,
          last: lastDate ? { date: lastDate, number: lastNumber!, status: lastStatus!, doctorId: lastDoctorId!, doctorName: lastDoctorName! } : null,
        })),
      };
    });
  }

  /** Quick look-up for the "Give a serial" form: a few recent matches by phone or name. */
  lookup(org: OrgContext, q: string) {
    return this.db.tenant(org.id, (tx) =>
      tx
        .select({ id: patients.id, name: patients.name, phone: patients.phone, ageYears: patients.ageYears, sex: patients.sex })
        .from(patients)
        .where(searchFilter(q))
        .orderBy(desc(patients.updatedAt))
        .limit(8),
    );
  }

  private async load(tx: Tx, org: OrgContext, id: string) {
    const [p] = await tx.select().from(patients).where(eq(patients.id, id));
    // Doctor-only members get "not found" for patients they never saw, the same answer as another centre's patient.
    if (!p) throw new NotFoundException('Patient not found');
    if (onlyOwnSessions(org)) {
      const [seen] = await tx.select({ ok: sql<number>`1` }).from(patients).where(and(eq(patients.id, id), this.seenBy(org.doctorId!)));
      if (!seen) throw new NotFoundException('Patient not found');
    }
    return p;
  }

  detail(org: OrgContext, id: string) {
    return this.db.tenant(org.id, async (tx) => {
      const p = await this.load(tx, org, id);
      const visits = await tx
        .select({
          serialId: serials.id,
          number: serials.number,
          status: serials.status,
          source: serials.source,
          arrivedAt: serials.arrivedAt,
          calledAt: serials.calledAt,
          completedAt: serials.completedAt,
          sessionId: sessions.id,
          date: sessions.date,
          startTime: sessions.startTime,
          doctorId: doctors.id,
          doctorName: doctors.name,
          chamberName: chambers.name,
        })
        .from(serials)
        .innerJoin(sessions, eq(sessions.id, serials.sessionId))
        .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
        .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
        .where(and(eq(serials.patientId, id), onlyOwnSessions(org) ? eq(sessions.doctorId, org.doctorId!) : undefined))
        .orderBy(desc(sessions.date), desc(serials.createdAt))
        .limit(200);
      const consent = await this.activeConsent(tx, id);
      const today = todayInDhaka();
      return {
        patient: p,
        consent: consent ? { givenAt: consent.givenAt, method: consent.method, noticeVersion: consent.noticeVersion } : null,
        stats: {
          visits: visits.filter((v) => v.status === 'done').length,
          noShows: visits.filter((v) => v.status === 'no_show').length,
          firstSeen: visits.filter((v) => v.status === 'done').at(-1)?.date ?? null,
        },
        upcoming: visits.filter((v) => v.date >= today && v.status === 'waiting').reverse(),
        visits: visits.filter((v) => !(v.date >= today && v.status === 'waiting')),
      };
    });
  }

  create(org: OrgContext, userId: string, input: PatientInput) {
    return this.db.tenant(org.id, async (tx) => {
      const [row] = await tx
        .insert(patients)
        .values({ orgId: org.id, name: input.name.trim(), phone: input.phone ?? null, ageYears: input.ageYears ?? null, sex: input.sex ?? null })
        .returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'patient.create', entity: 'patient', entityId: row.id });
      return row;
    });
  }

  update(org: OrgContext, userId: string, id: string, input: Partial<PatientInput>) {
    return this.db.tenant(org.id, async (tx) => {
      await this.load(tx, org, id);
      const [row] = await tx
        .update(patients)
        .set({ ...input, ...(input.name ? { name: input.name.trim() } : {}), updatedAt: new Date() })
        .where(eq(patients.id, id))
        .returning();
      // Field names only: the values are personal data.
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'patient.update', entity: 'patient', entityId: id, meta: { fields: Object.keys(input) } });
      return row;
    });
  }

  /** CSV of the organization's patients for the centre's own records. Admins only, and audited. */
  exportCsv(org: OrgContext, userId: string) {
    return this.db.tenant(org.id, async (tx) => {
      const rows = await tx
        .select({
          name: patients.name,
          phone: patients.phone,
          ageYears: patients.ageYears,
          sex: patients.sex,
          registered: sql<string>`to_char(${patients.createdAt} at time zone 'Asia/Dhaka', 'YYYY-MM-DD')`,
          visits: sql<number>`(select count(*)::int from ${serials} s where s.patient_id = ${PATIENT_ID} and s.status = 'done')`,
          lastVisit: sql<string | null>`(select max(se.date)::text from ${serials} s join ${sessions} se on se.id = s.session_id where s.patient_id = ${PATIENT_ID} and s.status = 'done')`,
        })
        .from(patients)
        .orderBy(asc(patients.name));
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'patient.export', entity: 'patient', meta: { count: rows.length } });
      const cell = (v: unknown) => {
        const t = v == null ? '' : String(v);
        // Quote, double inner quotes, and defuse spreadsheet formulas.
        return `"${(/^[=+\-@]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"`;
      };
      const head = ['Name', 'Mobile', 'Age', 'Sex', 'Registered', 'Visits', 'Last visit'];
      const local = (p: string | null) => (p?.startsWith('+880') ? `0${p.slice(4)}` : p);
      const body = rows.map((r) => [r.name, local(r.phone), r.ageYears, r.sex, r.registered, r.visits, r.lastVisit].map(cell).join(','));
      return '﻿' + [head.map(cell).join(','), ...body].join('\r\n') + '\r\n';
    });
  }

  // ---------- Consent ----------

  async activeConsent(tx: Tx, patientId: string) {
    const [c] = await tx
      .select()
      .from(consents)
      .where(and(eq(consents.patientId, patientId), isNull(consents.withdrawnAt)))
      .orderBy(desc(consents.givenAt))
      .limit(1);
    return c ?? null;
  }

  /** The desk or doctor ticks that the patient agreed to the privacy notice (method: assistant_tick). */
  recordConsent(org: OrgContext, userId: string, patientId: string) {
    return this.db.tenant(org.id, async (tx) => {
      await this.load(tx, org, patientId);
      const existing = await this.activeConsent(tx, patientId);
      if (existing) return existing;
      const [row] = await tx
        .insert(consents)
        .values({ orgId: org.id, patientId, noticeVersion: CONSENT_NOTICE_VERSION, method: 'assistant_tick', recordedBy: userId })
        .returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'consent.give', entity: 'patient', entityId: patientId });
      return row;
    });
  }

  withdrawConsent(org: OrgContext, userId: string, patientId: string) {
    return this.db.tenant(org.id, async (tx) => {
      await this.load(tx, org, patientId);
      const existing = await this.activeConsent(tx, patientId);
      if (!existing) throw new ConflictException('This patient has no consent on record');
      await tx.update(consents).set({ withdrawnAt: new Date() }).where(eq(consents.id, existing.id));
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'consent.withdraw', entity: 'patient', entityId: patientId });
      return { ok: true };
    });
  }

  // ---------- Appointments ----------

  /**
   * Bookings from today on: serials still waiting in sittings on or after `from`. An appointment
   * is a serial booked ahead (by phone, online or at the desk); it joins that day's live queue.
   */
  appointments(org: OrgContext, q: { from?: string; to?: string; doctorId?: string; q?: string; include: 'active' | 'all' }) {
    const today = todayInDhaka();
    const from = q.from ?? today;
    const to = q.to ?? addDays(from, 13);
    const doctorId = this.doctorScope(org, q.doctorId);
    return this.db.tenant(org.id, async (tx) => {
      const rows = await tx
        .select({
          id: serials.id,
          number: serials.number,
          status: serials.status,
          source: serials.source,
          arrivedAt: serials.arrivedAt,
          createdAt: serials.createdAt,
          patientId: patients.id,
          patientName: patients.name,
          patientPhone: patients.phone,
          patientAge: patients.ageYears,
          patientSex: patients.sex,
          sessionId: sessions.id,
          date: sessions.date,
          startTime: sessions.startTime,
          endTime: sessions.endTime,
          sessionStatus: sessions.status,
          doctorId: doctors.id,
          doctorName: doctors.name,
          chamberName: chambers.name,
        })
        .from(serials)
        .innerJoin(patients, eq(patients.id, serials.patientId))
        .innerJoin(sessions, eq(sessions.id, serials.sessionId))
        .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
        .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
        .where(
          and(
            gte(sessions.date, from),
            lte(sessions.date, to),
            q.include === 'active' ? inArray(serials.status, ['waiting', 'called']) : undefined,
            doctorId ? eq(sessions.doctorId, doctorId) : undefined,
            q.q ? searchFilter(q.q) : undefined,
          ),
        )
        .orderBy(asc(sessions.date), asc(sessions.startTime), asc(serials.number))
        .limit(500);
      return rows.map((r) => ({ ...r, expectedAt: clockAfter(r.startTime, (r.number - 1) * 8) }));
    });
  }
}
