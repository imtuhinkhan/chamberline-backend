import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, gte, isNull, lte, notInArray, sql } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { shortCode } from '../../common/random';
import { addDays, todayInDhaka, weekdayOf } from '../../common/time';
import { DatabaseService, type Tx } from '../../database/database.service';
import { chambers, doctors, memberships, schedules, serials, sessions } from '../../database/schema';
import { AuditService } from '../audit/audit.service';

export interface ScheduleInput {
  chamberId: string;
  doctorId: string;
  weekday: number;
  startTime: string;
  endTime?: string | null;
  dailyCap: number;
  bookingOpen?: boolean;
}

export interface SessionInput {
  chamberId: string;
  doctorId: string;
  date: string;
  startTime: string;
  endTime?: string | null;
  cap: number;
}

/** A doctor sees only their own sittings; desk staff and admins see all of the organization's. */
export function onlyOwnSessions(org: OrgContext) {
  return org.doctorId !== null && org.roles.every((r) => r === 'doctor');
}

@Injectable()
export class SchedulingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  private async assertChamberAndDoctor(tx: Tx, chamberId: string, doctorId: string) {
    const [chamber] = await tx.select({ id: chambers.id }).from(chambers).where(and(eq(chambers.id, chamberId), isNull(chambers.archivedAt)));
    if (!chamber) throw new NotFoundException('Chamber not found');
    const [member] = await tx
      .select({ status: memberships.status })
      .from(memberships)
      .where(and(eq(memberships.doctorId, doctorId), eq(memberships.role, 'doctor'), eq(memberships.status, 'active')));
    if (!member) throw new BadRequestException('This doctor has not joined yet. They need to accept the invitation first.');
  }

  // ---------- Weekly schedules ----------

  listSchedules(org: OrgContext) {
    return this.db.tenant(org.id, (tx) =>
      tx
        .select({
          id: schedules.id,
          chamberId: schedules.chamberId,
          chamberName: chambers.name,
          doctorId: schedules.doctorId,
          doctorName: doctors.name,
          weekday: schedules.weekday,
          startTime: schedules.startTime,
          endTime: schedules.endTime,
          dailyCap: schedules.dailyCap,
          bookingOpen: schedules.bookingOpen,
        })
        .from(schedules)
        .innerJoin(chambers, eq(chambers.id, schedules.chamberId))
        .innerJoin(doctors, eq(doctors.id, schedules.doctorId))
        .where(and(isNull(schedules.archivedAt), onlyOwnSessions(org) ? eq(schedules.doctorId, org.doctorId!) : undefined))
        .orderBy(asc(schedules.weekday), asc(schedules.startTime)),
    );
  }

  createSchedule(org: OrgContext, userId: string, input: ScheduleInput) {
    return this.db.tenant(org.id, async (tx) => {
      await this.assertChamberAndDoctor(tx, input.chamberId, input.doctorId);
      const [row] = await tx.insert(schedules).values({ ...input, orgId: org.id }).returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'schedule.create', entity: 'schedule', entityId: row.id });
      return row;
    });
  }

  updateSchedule(org: OrgContext, userId: string, id: string, input: Partial<Omit<ScheduleInput, 'chamberId' | 'doctorId'>>) {
    return this.db.tenant(org.id, async (tx) => {
      const [row] = await tx.update(schedules).set(input).where(and(eq(schedules.id, id), isNull(schedules.archivedAt))).returning();
      if (!row) throw new NotFoundException('Schedule not found');
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'schedule.update', entity: 'schedule', entityId: id });
      return row;
    });
  }

  archiveSchedule(org: OrgContext, userId: string, id: string) {
    return this.db.tenant(org.id, async (tx) => {
      const [row] = await tx.update(schedules).set({ archivedAt: new Date() }).where(eq(schedules.id, id)).returning({ id: schedules.id });
      if (!row) throw new NotFoundException('Schedule not found');
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'schedule.archive', entity: 'schedule', entityId: id });
      return { ok: true };
    });
  }

  // ---------- Dated sessions ----------

  /** Creates the day's sessions from the weekly schedules, once. Safe to call on every read. */
  async ensureSessionsFor(tx: Tx, orgId: string, date: string) {
    const rules = await tx
      .select()
      .from(schedules)
      .where(and(isNull(schedules.archivedAt), eq(schedules.weekday, weekdayOf(date))));
    for (const r of rules) {
      await tx
        .insert(sessions)
        .values({
          orgId,
          chamberId: r.chamberId,
          doctorId: r.doctorId,
          scheduleId: r.id,
          date,
          startTime: r.startTime,
          endTime: r.endTime,
          cap: r.dailyCap,
          displayCode: shortCode(),
        })
        .onConflictDoNothing({ target: [sessions.scheduleId, sessions.date] });
    }
  }

  listSessions(org: OrgContext, date: string) {
    return this.db.tenant(org.id, async (tx) => {
      await this.ensureSessionsFor(tx, org.id, date);
      return tx
        .select({
          id: sessions.id,
          date: sessions.date,
          startTime: sessions.startTime,
          endTime: sessions.endTime,
          status: sessions.status,
          cap: sessions.cap,
          delayMinutes: sessions.delayMinutes,
          displayCode: sessions.displayCode,
          chamberId: sessions.chamberId,
          chamberName: chambers.name,
          chamberRoom: chambers.room,
          doctorId: sessions.doctorId,
          doctorName: doctors.name,
          doctorSpecialty: doctors.specialty,
          booked: sql<number>`(select count(*)::int from ${serials} s where s.session_id = ${sessions.id} and s.status <> 'cancelled')`,
          waiting: sql<number>`(select count(*)::int from ${serials} s where s.session_id = ${sessions.id} and s.status = 'waiting')`,
          done: sql<number>`(select count(*)::int from ${serials} s where s.session_id = ${sessions.id} and s.status = 'done')`,
          nowServing: sql<number | null>`(select s.number from ${serials} s where s.id = ${sessions.nowServingSerialId})`,
        })
        .from(sessions)
        .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
        .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
        .where(and(eq(sessions.date, date), onlyOwnSessions(org) ? eq(sessions.doctorId, org.doctorId!) : undefined))
        .orderBy(asc(sessions.startTime), asc(doctors.name));
    });
  }

  /** An extra sitting outside the weekly pattern. */
  createSession(org: OrgContext, userId: string, input: SessionInput) {
    return this.db.tenant(org.id, async (tx) => {
      await this.assertChamberAndDoctor(tx, input.chamberId, input.doctorId);
      const [row] = await tx
        .insert(sessions)
        .values({ ...input, orgId: org.id, displayCode: shortCode() })
        .returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'session.create', entity: 'session', entityId: row.id });
      return row;
    });
  }

  updateSession(org: OrgContext, userId: string, id: string, input: { cap?: number; startTime?: string; endTime?: string | null }) {
    return this.db.tenant(org.id, async (tx) => {
      const [current] = await tx.select().from(sessions).where(eq(sessions.id, id));
      if (!current) throw new NotFoundException('Session not found');
      if (input.cap !== undefined && input.cap < current.lastNumber) {
        throw new ConflictException(`${current.lastNumber} serials are already given out, so the limit cannot go below that`);
      }
      const [row] = await tx.update(sessions).set(input).where(eq(sessions.id, id)).returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'session.update', entity: 'session', entityId: id });
      return row;
    });
  }

  /**
   * Sittings a patient can be booked into, from today forward: generated from the weekly
   * schedules, not closed or cancelled, with how full each is and when the next serial
   * would be seen (start time plus 8 minutes for each patient booked before them).
   */
  bookableSittings(org: OrgContext, q: { doctorId?: string; from?: string; days: number }) {
    const today = todayInDhaka();
    const from = q.from && q.from > today ? q.from : today;
    const to = addDays(from, q.days - 1);
    return this.db.tenant(org.id, async (tx) => {
      for (let d = from; d <= to; d = addDays(d, 1)) await this.ensureSessionsFor(tx, org.id, d);
      const own = onlyOwnSessions(org);
      return tx
        .select({
          id: sessions.id,
          date: sessions.date,
          startTime: sessions.startTime,
          endTime: sessions.endTime,
          status: sessions.status,
          cap: sessions.cap,
          chamberId: sessions.chamberId,
          chamberName: chambers.name,
          chamberRoom: chambers.room,
          doctorId: sessions.doctorId,
          doctorName: doctors.name,
          doctorSpecialty: doctors.specialty,
          booked: sql<number>`(select count(*)::int from ${serials} s where s.session_id = ${sessions.id} and s.status <> 'cancelled')`,
          nextNumber: sql<number>`${sessions.lastNumber} + 1`,
        })
        .from(sessions)
        .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
        .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
        .where(
          and(
            gte(sessions.date, from),
            lte(sessions.date, to),
            notInArray(sessions.status, ['closed', 'cancelled']),
            own ? eq(sessions.doctorId, org.doctorId!) : q.doctorId ? eq(sessions.doctorId, q.doctorId) : undefined,
          ),
        )
        .orderBy(asc(sessions.date), asc(sessions.startTime), asc(doctors.name));
    });
  }
}
