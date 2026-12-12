import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { publicToken } from '../../common/random';
import { DatabaseService, type Tx } from '../../database/database.service';
import { chambers, doctors, patients, serials, sessions } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { QueueEvents } from './queue.events';

export interface NewSerialInput {
  patient: { name: string; phone?: string | null; ageYears?: number | null; sex?: 'female' | 'male' | 'other' | null };
  source: 'walk_in' | 'phone' | 'online';
}

const DEFAULT_CONSULT_MINUTES = 8;
const ACTIVE = ['waiting', 'called'] as const;

/**
 * The serial queue. The server is the only place that hands out numbers or changes a serial's
 * status. Every command locks the session row (SELECT ... FOR UPDATE), changes it in one
 * transaction, bumps queue_version and, after commit, pushes the new snapshot to everyone
 * watching that session.
 */
@Injectable()
export class QueueService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly events: QueueEvents,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
  ) {}

  // ---------- Reads ----------

  snapshot(org: OrgContext, sessionId: string) {
    return this.db.tenant(org.id, (tx) => this.buildSnapshot(tx, sessionId));
  }

  async buildSnapshot(tx: Tx, sessionId: string) {
    const [session] = await tx
      .select({
        id: sessions.id,
        date: sessions.date,
        startTime: sessions.startTime,
        endTime: sessions.endTime,
        status: sessions.status,
        cap: sessions.cap,
        version: sessions.queueVersion,
        delayMinutes: sessions.delayMinutes,
        delayNote: sessions.delayNote,
        displayCode: sessions.displayCode,
        nowServingSerialId: sessions.nowServingSerialId,
        lastNumber: sessions.lastNumber,
        chamberName: chambers.name,
        chamberRoom: chambers.room,
        doctorId: doctors.id,
        doctorName: doctors.name,
        doctorSpecialty: doctors.specialty,
      })
      .from(sessions)
      .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
      .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
      .where(eq(sessions.id, sessionId));
    if (!session) throw new NotFoundException('Session not found');

    const rows = await tx
      .select({
        id: serials.id,
        number: serials.number,
        position: serials.position,
        status: serials.status,
        source: serials.source,
        calledAt: serials.calledAt,
        completedAt: serials.completedAt,
        createdAt: serials.createdAt,
        publicToken: serials.publicToken,
        patientId: patients.id,
        patientName: patients.name,
        patientPhone: patients.phone,
        patientAge: patients.ageYears,
        patientSex: patients.sex,
      })
      .from(serials)
      .innerJoin(patients, eq(patients.id, serials.patientId))
      .where(eq(serials.sessionId, sessionId))
      .orderBy(asc(serials.position));

    const done = rows.filter((r) => r.status === 'done' && r.calledAt && r.completedAt);
    const avg = done.length
      ? Math.max(2, Math.round(done.reduce((s, r) => s + (r.completedAt!.getTime() - r.calledAt!.getTime()), 0) / done.length / 60000))
      : DEFAULT_CONSULT_MINUTES;

    return {
      session,
      averageConsultMinutes: avg,
      counts: {
        waiting: rows.filter((r) => r.status === 'waiting').length,
        done: rows.filter((r) => r.status === 'done').length,
        noShow: rows.filter((r) => r.status === 'no_show').length,
        booked: rows.filter((r) => r.status !== 'cancelled').length,
      },
      nowServing: rows.find((r) => r.id === session.nowServingSerialId) ?? null,
      serials: rows,
    };
  }

  /** Patient look-up for the desk's add form: recent patients of this organization by phone or name. */
  searchPatients(org: OrgContext, q: string) {
    const term = q.trim();
    return this.db.tenant(org.id, (tx) =>
      tx
        .select()
        .from(patients)
        .where(or(ilike(patients.phone, `%${term.replace(/^0/, '')}%`), ilike(patients.name, `%${term}%`)))
        .orderBy(sql`${patients.createdAt} desc`)
        .limit(8),
    );
  }

  // ---------- Commands ----------

  private async lockSession(tx: Tx, sessionId: string) {
    const res = await tx.execute<{ id: string; status: string; cap: number; last_number: number; now_serving_serial_id: string | null }>(
      sql`select id, status, cap, last_number, now_serving_serial_id from ${sessions} where id = ${sessionId} for update`,
    );
    const row = res.rows[0];
    if (!row) throw new NotFoundException('Session not found');
    return row;
  }

  private async bump(tx: Tx, sessionId: string, patch: Partial<typeof sessions.$inferInsert> = {}) {
    await tx
      .update(sessions)
      .set({ ...patch, queueVersion: sql`${sessions.queueVersion} + 1` })
      .where(eq(sessions.id, sessionId));
  }

  /** Runs a command and broadcasts the resulting snapshot after the transaction commits. */
  private async command<T>(org: OrgContext, sessionId: string, fn: (tx: Tx) => Promise<T>) {
    const { result, snapshot } = await this.db.tenant(org.id, async (tx) => {
      const result = await fn(tx);
      const snapshot = await this.buildSnapshot(tx, sessionId);
      return { result, snapshot };
    });
    this.events.publish(sessionId, snapshot);
    return { result, snapshot };
  }

  async addSerial(org: OrgContext, userId: string, sessionId: string, input: NewSerialInput, idempotencyKey?: string) {
    if (idempotencyKey) {
      const existing = await this.db.tenant(org.id, (tx) =>
        tx.select({ id: serials.id, sessionId: serials.sessionId }).from(serials).where(eq(serials.idempotencyKey, idempotencyKey)),
      );
      if (existing[0]) {
        const snapshot = await this.snapshot(org, existing[0].sessionId);
        return { serial: snapshot.serials.find((s) => s.id === existing[0].id)!, snapshot, replayed: true };
      }
    }

    let sms: { to: string; text: string } | null = null;
    const { result, snapshot } = await this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      if (session.status === 'closed' || session.status === 'cancelled') throw new ConflictException('This session is closed');
      const [{ booked }] = await tx
        .select({ booked: sql<number>`count(*)::int` })
        .from(serials)
        .where(and(eq(serials.sessionId, sessionId), sql`${serials.status} <> 'cancelled'`));
      if (booked >= session.cap) throw new ConflictException(`Today's list is full (${session.cap} patients). Raise the limit to add more.`);

      const patientId = await this.findOrCreatePatient(tx, org.id, input.patient);
      const number = session.last_number + 1;
      const [{ maxPos }] = await tx
        .select({ maxPos: sql<number>`coalesce(max(${serials.position}), 0)::int` })
        .from(serials)
        .where(eq(serials.sessionId, sessionId));
      const [serial] = await tx
        .insert(serials)
        .values({
          orgId: org.id,
          sessionId,
          patientId,
          number,
          position: maxPos + 1,
          source: input.source,
          publicToken: publicToken(),
          idempotencyKey: idempotencyKey ?? null,
          createdBy: userId,
        })
        .returning();
      await this.bump(tx, sessionId, { lastNumber: number });
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.create', entity: 'serial', entityId: serial.id, meta: { number } });

      if (input.patient.phone) {
        const [meta] = await tx
          .select({ doctorName: doctors.name, date: sessions.date })
          .from(sessions)
          .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
          .where(eq(sessions.id, sessionId));
        const link = `${this.config.get('PUBLIC_WEB_URL') ?? ''}/p/${serial.publicToken}`;
        sms = { to: input.patient.phone, text: `Serial ${number} for Dr. ${meta.doctorName}, ${meta.date}. Live position: ${link}` };
      }
      return serial;
    });
    if (sms) this.notifications.sendLater((sms as { to: string }).to, (sms as { text: string }).text);
    return { serial: snapshot.serials.find((s) => s.id === result.id)!, snapshot, replayed: false };
  }

  private async findOrCreatePatient(tx: Tx, orgId: string, p: NewSerialInput['patient']) {
    if (p.phone) {
      const [match] = await tx
        .select({ id: patients.id })
        .from(patients)
        .where(and(eq(patients.phone, p.phone), ilike(patients.name, p.name.trim())));
      if (match) return match.id;
    }
    const [created] = await tx
      .insert(patients)
      .values({ orgId, name: p.name.trim(), phone: p.phone ?? null, ageYears: p.ageYears ?? null, sex: p.sex ?? null })
      .returning({ id: patients.id });
    return created.id;
  }

  /** Finishes whoever is with the doctor now and calls the next person in line. */
  callNext(org: OrgContext, userId: string, sessionId: string) {
    return this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      if (session.status === 'closed' || session.status === 'cancelled') throw new ConflictException('This session is closed');
      await this.finishCurrent(tx, session.now_serving_serial_id);
      const [next] = await tx
        .select({ id: serials.id, number: serials.number })
        .from(serials)
        .where(and(eq(serials.sessionId, sessionId), eq(serials.status, 'waiting')))
        .orderBy(asc(serials.position))
        .limit(1);
      if (!next) {
        await this.bump(tx, sessionId, { nowServingSerialId: null, status: 'open' });
        return { called: null };
      }
      await tx.update(serials).set({ status: 'called', calledAt: new Date() }).where(eq(serials.id, next.id));
      await this.bump(tx, sessionId, { nowServingSerialId: next.id, status: 'open' });
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.call', entity: 'serial', entityId: next.id });
      return { called: next.number };
    });
  }

  private async finishCurrent(tx: Tx, serialId: string | null) {
    if (!serialId) return;
    await tx
      .update(serials)
      .set({ status: 'done', completedAt: new Date() })
      .where(and(eq(serials.id, serialId), eq(serials.status, 'called')));
  }

  private async loadSerial(tx: Tx, serialId: string) {
    const [serial] = await tx.select().from(serials).where(eq(serials.id, serialId));
    if (!serial) throw new NotFoundException('Serial not found');
    return serial;
  }

  async sessionOfSerial(org: OrgContext, serialId: string) {
    return this.db.tenant(org.id, async (tx) => (await this.loadSerial(tx, serialId)).sessionId);
  }

  /** Call one particular serial out of turn (for example an elderly patient). */
  async call(org: OrgContext, userId: string, serialId: string) {
    const sessionId = await this.sessionOfSerial(org, serialId);
    return this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      const serial = await this.loadSerial(tx, serialId);
      if (serial.status !== 'waiting') throw new ConflictException(`Serial ${serial.number} is not waiting`);
      if (session.now_serving_serial_id !== serialId) await this.finishCurrent(tx, session.now_serving_serial_id);
      await tx.update(serials).set({ status: 'called', calledAt: new Date() }).where(eq(serials.id, serialId));
      await this.bump(tx, sessionId, { nowServingSerialId: serialId, status: 'open' });
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.call', entity: 'serial', entityId: serialId });
      return { called: serial.number };
    });
  }

  async complete(org: OrgContext, userId: string, serialId: string) {
    const sessionId = await this.sessionOfSerial(org, serialId);
    return this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      const serial = await this.loadSerial(tx, serialId);
      if (serial.status === 'done') return { ok: true }; // already done on another device: ignore
      if (!(ACTIVE as readonly string[]).includes(serial.status)) throw new ConflictException(`Serial ${serial.number} cannot be marked done`);
      await tx.update(serials).set({ status: 'done', completedAt: new Date(), calledAt: serial.calledAt ?? new Date() }).where(eq(serials.id, serialId));
      await this.bump(tx, sessionId, session.now_serving_serial_id === serialId ? { nowServingSerialId: null } : {});
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.complete', entity: 'serial', entityId: serialId });
      return { ok: true };
    });
  }

  /** Mark a no-show. With moveToEnd the patient keeps their number but goes to the back of the line. */
  async noShow(org: OrgContext, userId: string, serialId: string, moveToEnd: boolean) {
    const sessionId = await this.sessionOfSerial(org, serialId);
    return this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      const serial = await this.loadSerial(tx, serialId);
      if (!(ACTIVE as readonly string[]).includes(serial.status)) throw new ConflictException(`Serial ${serial.number} is not in line`);
      if (moveToEnd) {
        const [{ maxPos }] = await tx
          .select({ maxPos: sql<number>`coalesce(max(${serials.position}), 0)::int` })
          .from(serials)
          .where(eq(serials.sessionId, sessionId));
        await tx.update(serials).set({ status: 'waiting', position: maxPos + 1, calledAt: null }).where(eq(serials.id, serialId));
      } else {
        await tx.update(serials).set({ status: 'no_show' }).where(eq(serials.id, serialId));
      }
      await this.bump(tx, sessionId, session.now_serving_serial_id === serialId ? { nowServingSerialId: null } : {});
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: moveToEnd ? 'serial.move_to_end' : 'serial.no_show', entity: 'serial', entityId: serialId });
      return { ok: true };
    });
  }

  /** Put a no-show or done patient back in line, at the end. */
  async restore(org: OrgContext, userId: string, serialId: string) {
    const sessionId = await this.sessionOfSerial(org, serialId);
    return this.command(org, sessionId, async (tx) => {
      await this.lockSession(tx, sessionId);
      const serial = await this.loadSerial(tx, serialId);
      if (!['no_show', 'cancelled'].includes(serial.status)) throw new ConflictException(`Serial ${serial.number} is already in line`);
      const [{ maxPos }] = await tx
        .select({ maxPos: sql<number>`coalesce(max(${serials.position}), 0)::int` })
        .from(serials)
        .where(eq(serials.sessionId, sessionId));
      await tx.update(serials).set({ status: 'waiting', position: maxPos + 1 }).where(eq(serials.id, serialId));
      await this.bump(tx, sessionId);
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.restore', entity: 'serial', entityId: serialId });
      return { ok: true };
    });
  }

  async cancel(org: OrgContext, userId: string, serialId: string) {
    const sessionId = await this.sessionOfSerial(org, serialId);
    return this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      const serial = await this.loadSerial(tx, serialId);
      if (serial.status === 'done') throw new ConflictException('A finished visit cannot be cancelled');
      await tx.update(serials).set({ status: 'cancelled' }).where(eq(serials.id, serialId));
      await this.bump(tx, sessionId, session.now_serving_serial_id === serialId ? { nowServingSerialId: null } : {});
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.cancel', entity: 'serial', entityId: serialId });
      return { ok: true };
    });
  }

  setStatus(org: OrgContext, userId: string, sessionId: string, status: 'open' | 'paused' | 'closed' | 'cancelled') {
    return this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      if (session.status === 'cancelled') throw new ConflictException('This session was cancelled');
      if (status === 'closed') await this.finishCurrent(tx, session.now_serving_serial_id);
      await this.bump(tx, sessionId, status === 'closed' || status === 'cancelled' ? { status, nowServingSerialId: null } : { status });
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: `session.${status}`, entity: 'session', entityId: sessionId });
      return { ok: true };
    });
  }

  /** "Doctor is running late": shows on every patient page and texts everyone still waiting. */
  async delay(org: OrgContext, userId: string, sessionId: string, minutes: number, note: string | null) {
    const waiting = new Array<{ phone: string | null; number: number }>();
    const out = await this.command(org, sessionId, async (tx) => {
      await this.lockSession(tx, sessionId);
      await this.bump(tx, sessionId, { delayMinutes: minutes, delayNote: note });
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'session.delay', entity: 'session', entityId: sessionId, meta: { minutes } });
      const rows = await tx
        .select({ phone: patients.phone, number: serials.number })
        .from(serials)
        .innerJoin(patients, eq(patients.id, serials.patientId))
        .where(and(eq(serials.sessionId, sessionId), inArray(serials.status, ['waiting'])));
      waiting.push(...rows);
      return { ok: true };
    });
    if (minutes > 0) {
      const doctor = out.snapshot.session.doctorName;
      for (const w of waiting) {
        if (w.phone) this.notifications.sendLater(w.phone, `Dr. ${doctor} is running about ${minutes} minutes late today. Your serial ${w.number} is kept.`);
      }
    }
    return out;
  }
}
