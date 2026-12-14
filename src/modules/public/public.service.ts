import { GoneException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { todayInDhaka } from '../../common/time';
import { DatabaseService } from '../../database/database.service';
import { chambers, doctors, organizations, patients, serials, sessions } from '../../database/schema';
import { CacheService } from '../cache/cache.service';

interface SessionPublic {
  sessionId: string;
  date: string;
  startTime: string;
  status: string;
  doctorName: string;
  doctorSpecialty: string | null;
  chamberName: string;
  chamberArea: string | null;
  orgName: string;
  delayMinutes: number;
  delayNote: string | null;
  lastCallAt: Date | null;
  nowServing: number | null;
  averageConsultMinutes: number;
  line: { number: number; position: number }[];
  upcoming: number[];
}

/**
 * Public, unauthenticated pages behind SMS links and waiting-room screens. They show no
 * patient data beyond a first name, and the patient link dies after the session day.
 * Reads go through the system role (no tenant is known yet) and are cached for 5 seconds,
 * so a thousand phones refreshing costs almost nothing.
 */
@Injectable()
export class PublicService {
  constructor(
    private readonly db: DatabaseService,
    private readonly cache: CacheService,
  ) {}

  private sessionData(sessionId: string): Promise<SessionPublic> {
    return this.cache.getOrSet(`public:session:${sessionId}`, 5, async () => {
      const [s] = await this.db.system
        .select({
          sessionId: sessions.id,
          date: sessions.date,
          startTime: sessions.startTime,
          status: sessions.status,
          delayMinutes: sessions.delayMinutes,
          delayNote: sessions.delayNote,
          lastCallAt: sessions.lastCallAt,
          nowServingSerialId: sessions.nowServingSerialId,
          doctorName: doctors.name,
          doctorSpecialty: doctors.specialty,
          chamberName: chambers.name,
          chamberArea: chambers.area,
          orgName: organizations.name,
        })
        .from(sessions)
        .innerJoin(doctors, eq(doctors.id, sessions.doctorId))
        .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
        .innerJoin(organizations, eq(organizations.id, sessions.orgId))
        .where(eq(sessions.id, sessionId));
      if (!s) throw new NotFoundException();

      const rows = await this.db.system
        .select({ id: serials.id, number: serials.number, position: serials.position, status: serials.status, calledAt: serials.calledAt, completedAt: serials.completedAt })
        .from(serials)
        .where(and(eq(serials.sessionId, sessionId), inArray(serials.status, ['waiting', 'called', 'done'])))
        .orderBy(asc(serials.position));
      const done = rows.filter((r) => r.status === 'done' && r.calledAt && r.completedAt);
      const avg = done.length
        ? Math.max(2, Math.round(done.reduce((a, r) => a + (r.completedAt!.getTime() - r.calledAt!.getTime()), 0) / done.length / 60000))
        : 8;
      const waiting = rows.filter((r) => r.status === 'waiting');
      const { nowServingSerialId, ...rest } = s;
      return {
        ...rest,
        nowServing: rows.find((r) => r.id === nowServingSerialId)?.number ?? null,
        averageConsultMinutes: avg,
        line: waiting.map((r) => ({ number: r.number, position: r.position })),
        upcoming: waiting.slice(0, 6).map((r) => r.number),
      };
    });
  }

  /** The patient's live page: now serving, my number, how many ahead, rough wait. */
  async patientView(token: string) {
    const [serial] = await this.db.system
      .select({ sessionId: serials.sessionId, number: serials.number, position: serials.position, status: serials.status, patientName: patients.name, date: sessions.date })
      .from(serials)
      .innerJoin(patients, eq(patients.id, serials.patientId))
      .innerJoin(sessions, eq(sessions.id, serials.sessionId))
      .where(eq(serials.publicToken, token));
    if (!serial) throw new NotFoundException('This link is not valid');
    if (serial.date < todayInDhaka()) throw new GoneException('This serial was for an earlier day');

    const s = await this.sessionData(serial.sessionId);
    const ahead = serial.status === 'waiting' ? s.line.filter((l) => l.position < serial.position).length : 0;
    return {
      doctor: { name: s.doctorName, specialty: s.doctorSpecialty },
      place: { chamber: s.chamberName, area: s.chamberArea, organization: s.orgName },
      date: s.date,
      startTime: s.startTime,
      sessionStatus: s.status,
      delay: s.delayMinutes > 0 ? { minutes: s.delayMinutes, note: s.delayNote } : null,
      nowServing: s.nowServing,
      me: {
        firstName: serial.patientName.trim().split(/\s+/)[0],
        number: serial.number,
        status: serial.status,
        ahead,
        estimatedWaitMinutes: serial.status === 'waiting' ? ahead * s.averageConsultMinutes + s.delayMinutes : 0,
      },
      refreshSeconds: 15,
    };
  }

  /** Full-screen waiting-room display: numbers only, never names. */
  async display(code: string) {
    const [session] = await this.db.system.select({ id: sessions.id, date: sessions.date }).from(sessions).where(eq(sessions.displayCode, code.toUpperCase()));
    if (!session) throw new NotFoundException('No session with this code');
    const s = await this.sessionData(session.id);
    return {
      doctor: { name: s.doctorName, specialty: s.doctorSpecialty },
      place: { chamber: s.chamberName, organization: s.orgName },
      date: s.date,
      sessionStatus: s.status,
      delay: s.delayMinutes > 0 ? { minutes: s.delayMinutes, note: s.delayNote } : null,
      nowServing: s.nowServing,
      /** Changes on every call and recall; the screen flashes the number when it does. */
      lastCallAt: s.lastCallAt,
      upcoming: s.upcoming,
      waiting: s.line.length,
      refreshSeconds: 10,
    };
  }
}
