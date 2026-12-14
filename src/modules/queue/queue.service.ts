import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, eq, ilike, inArray, sql } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { publicToken } from '../../common/random';
import { todayInDhaka } from '../../common/time';
import { DatabaseService, type Tx } from '../../database/database.service';
import { chambers, doctors, organizations, patients, serials, sessions } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { QueueEvents } from './queue.events';

export interface NewSerialInput {
  patient: { name: string; phone?: string | null; ageYears?: number | null; sex?: 'female' | 'male' | 'other' | null };
  source: 'walk_in' | 'phone' | 'online';
  /** Text the patient their serial and live link. Defaults to true when there is a phone number. */
  notify?: boolean;
}

/** "17:00:00" plus minutes → "5:56 PM" */
export function clockAfter(start: string, minutes: number) {
  const [h, m] = start.split(':').map(Number);
  const total = h * 60 + m + minutes;
  const hh = Math.floor(total / 60) % 24;
  const mm = total % 60;
  return `${hh % 12 === 0 ? 12 : hh % 12}:${String(mm).padStart(2, '0')} ${hh >= 12 ? 'PM' : 'AM'}`;
}

/** "2026-12-15" → "Tue 15 Dec" */
function shortDate(date: string) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${date}T00:00:00Z`));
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
        lastCallAt: sessions.lastCallAt,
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
        arrivedAt: serials.arrivedAt,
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
      const { serial, text } = await this.insertSerial(tx, org, userId, sessionId, {
        patientId: await this.findOrCreatePatient(tx, org.id, input.patient),
        source: input.source,
        idempotencyKey: idempotencyKey ?? null,
      });
      if (input.patient.phone && input.notify !== false) sms = { to: input.patient.phone, text };
      return serial;
    });
    const out = sms as { to: string; text: string } | null;
    if (out) this.notifications.sendLater(out.to, out.text);
    return { serial: snapshot.serials.find((s) => s.id === result.id)!, snapshot, replayed: false };
  }

  /**
   * Gives the next number in a locked session. Shared by a new serial and by moving a booking
   * to another day. Returns the SMS text the patient should get (no clinical words, only the link).
   */
  private async insertSerial(
    tx: Tx,
    org: OrgContext,
    userId: string,
    sessionId: string,
    p: { patientId: string; source: 'walk_in' | 'phone' | 'online'; idempotencyKey: string | null },
  ) {
    const session = await this.lockSession(tx, sessionId);
    if (session.status === 'closed' || session.status === 'cancelled') throw new ConflictException('This sitting is closed');
    const [meta] = await tx
      .select({ doctorName: doctors.name, date: sessions.date, startTime: sessions.startTime, orgName: organizations.name })
      .from(sessions)
      .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
      .innerJoin(organizations, eq(organizations.id, sessions.orgId))
      .where(eq(sessions.id, sessionId));
    if (meta.date < todayInDhaka()) throw new ConflictException('This sitting was on an earlier day. Pick today or a later date.');
    const [{ booked }] = await tx
      .select({ booked: sql<number>`count(*)::int` })
      .from(serials)
      .where(and(eq(serials.sessionId, sessionId), sql`${serials.status} <> 'cancelled'`));
    if (booked >= session.cap) throw new ConflictException(`This sitting is full (${session.cap} patients). Raise the limit to add more.`);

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
        patientId: p.patientId,
        number,
        position: maxPos + 1,
        source: p.source,
        publicToken: publicToken(),
        idempotencyKey: p.idempotencyKey,
        // A walk-in is standing at the desk; a booking checks in when they come.
        arrivedAt: p.source === 'walk_in' ? new Date() : null,
        createdBy: userId,
      })
      .returning();
    await this.bump(tx, sessionId, { lastNumber: number });
    await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.create', entity: 'serial', entityId: serial.id, meta: { number } });

    const link = `${this.config.get('PUBLIC_WEB_URL') ?? ''}/p/${serial.publicToken}`;
    const when = meta.date === todayInDhaka() ? 'today' : shortDate(meta.date);
    const comeBy = clockAfter(meta.startTime, (number - 1) * DEFAULT_CONSULT_MINUTES);
    const text = `Serial ${number} for Dr. ${meta.doctorName}, ${when} at ${meta.orgName}. Come by about ${comeBy}. Live: ${link}`;
    return { serial, text };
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
      await tx
        .update(serials)
        .set({ status: 'called', calledAt: new Date(), arrivedAt: sql`coalesce(${serials.arrivedAt}, now())` })
        .where(eq(serials.id, next.id));
      await this.bump(tx, sessionId, { nowServingSerialId: next.id, status: 'open', lastCallAt: new Date() });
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
      await tx
        .update(serials)
        .set({ status: 'called', calledAt: new Date(), arrivedAt: sql`coalesce(${serials.arrivedAt}, now())` })
        .where(eq(serials.id, serialId));
      await this.bump(tx, sessionId, { nowServingSerialId: serialId, status: 'open', lastCallAt: new Date() });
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

  /** Call the patient who is with the doctor again (they didn't hear). The waiting-room screen flashes the number. */
  recall(org: OrgContext, userId: string, sessionId: string) {
    return this.command(org, sessionId, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      if (!session.now_serving_serial_id) throw new ConflictException('Nobody has been called yet');
      await this.bump(tx, sessionId, { lastCallAt: new Date() });
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.recall', entity: 'serial', entityId: session.now_serving_serial_id });
      return { ok: true };
    });
  }

  /** Check a booked patient in at the desk, or undo it. */
  async arrive(org: OrgContext, userId: string, serialId: string, arrived: boolean) {
    const sessionId = await this.sessionOfSerial(org, serialId);
    return this.command(org, sessionId, async (tx) => {
      await this.lockSession(tx, sessionId);
      const serial = await this.loadSerial(tx, serialId);
      if (serial.status !== 'waiting') throw new ConflictException(`Serial ${serial.number} is not waiting`);
      await tx.update(serials).set({ arrivedAt: arrived ? new Date() : null }).where(eq(serials.id, serialId));
      await this.bump(tx, sessionId);
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: arrived ? 'serial.arrive' : 'serial.unarrive', entity: 'serial', entityId: serialId });
      return { ok: true };
    });
  }

  /**
   * Move a booking to another sitting (another day or doctor's chamber): the old serial is
   * cancelled and the patient gets the next number in the new one. Both sessions are locked in
   * id order so two desks moving patients in opposite directions cannot deadlock.
   */
  async move(org: OrgContext, userId: string, serialId: string, toSessionId: string, notify: boolean) {
    const fromSessionId = await this.sessionOfSerial(org, serialId);
    if (fromSessionId === toSessionId) throw new ConflictException('The patient is already in this sitting');
    let sms: { to: string; text: string } | null = null;
    const out = await this.db.tenant(org.id, async (tx) => {
      for (const id of [fromSessionId, toSessionId].sort()) await this.lockSession(tx, id);
      const old = await this.loadSerial(tx, serialId);
      if (old.status !== 'waiting') throw new ConflictException(`Serial ${old.number} is not waiting, so it cannot be moved`);
      if (old.id === (await this.lockSession(tx, fromSessionId)).now_serving_serial_id) throw new ConflictException('This patient is with the doctor now');
      const { serial, text } = await this.insertSerial(tx, org, userId, toSessionId, { patientId: old.patientId, source: old.source, idempotencyKey: null });
      await tx.update(serials).set({ status: 'cancelled' }).where(eq(serials.id, serialId));
      await this.bump(tx, fromSessionId);
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'serial.move', entity: 'serial', entityId: serialId, meta: { to: serial.id } });
      const [patient] = await tx.select({ phone: patients.phone }).from(patients).where(eq(patients.id, old.patientId));
      if (patient?.phone && notify) sms = { to: patient.phone, text };
      return { serialId: serial.id, from: await this.buildSnapshot(tx, fromSessionId), to: await this.buildSnapshot(tx, toSessionId) };
    });
    this.events.publish(fromSessionId, out.from);
    this.events.publish(toSessionId, out.to);
    const msg = sms as { to: string; text: string } | null;
    if (msg) this.notifications.sendLater(msg.to, msg.text);
    return { serial: out.to.serials.find((s) => s.id === out.serialId)!, snapshot: out.from, target: out.to };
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
