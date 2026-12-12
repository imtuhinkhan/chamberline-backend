import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, between, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { DatabaseService } from '../../database/database.service';
import { chambers, claimRequests, doctors, memberships, organizations, serials, sessions, users } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

export interface DoctorInput {
  name: string;
  bmdcNumber: string;
  phone: string;
  specialty?: string | null;
  qualifications?: string | null;
}

export type DoctorSignupResult =
  | { status: 'created'; doctorId: string }
  | { status: 'claim_available'; claimId: string; doctorName: string; addedBy: string | null }
  | { status: 'pending_review'; claimId: string; reason: 'phone_mismatch' | 'bmdc_already_claimed' };

/**
 * Doctor profiles and the linking rules from the architecture doc:
 * - BMDC + phone match an unclaimed profile: the doctor confirms, one account, both schedules.
 * - BMDC matches, phone differs: no automatic link; a Chamberline admin checks the certificate.
 * - A centre adding a doctor who already exists sends an invitation instead of a duplicate.
 * doctors is a global directory (BMDC numbers are unique nationally), so writes use the system role.
 */
@Injectable()
export class DoctorsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------- Organization side ----------

  listInOrg(org: OrgContext) {
    return this.db.tenant(org.id, (tx) =>
      tx
        .select({
          membershipId: memberships.id,
          status: memberships.status,
          doctorId: doctors.id,
          name: doctors.name,
          bmdcNumber: doctors.bmdcNumber,
          phone: doctors.phone,
          specialty: doctors.specialty,
          qualifications: doctors.qualifications,
          claimed: sql<boolean>`${doctors.userId} IS NOT NULL`,
        })
        .from(memberships)
        .innerJoin(doctors, eq(doctors.id, memberships.doctorId))
        .where(and(eq(memberships.role, 'doctor'), ne(memberships.status, 'ended')))
        .orderBy(asc(doctors.name)),
    );
  }

  async addToOrg(org: OrgContext, userId: string, input: DoctorInput) {
    return this.db.system.transaction(async (tx) => {
      const [existing] = await tx.select().from(doctors).where(eq(doctors.bmdcNumber, input.bmdcNumber));

      if (!existing) {
        const [doctor] = await tx
          .insert(doctors)
          .values({ ...input, createdByOrgId: org.id })
          .returning();
        const [m] = await tx.insert(memberships).values({ orgId: org.id, doctorId: doctor.id, role: 'doctor', status: 'active', invitedBy: userId }).returning();
        await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'doctor.create', entity: 'doctor', entityId: doctor.id });
        return { outcome: 'created' as const, membershipId: m.id, doctorId: doctor.id };
      }

      const [already] = await tx
        .select({ id: memberships.id })
        .from(memberships)
        .where(and(eq(memberships.orgId, org.id), eq(memberships.doctorId, existing.id), ne(memberships.status, 'ended')));
      if (already) throw new ConflictException(`${existing.name} is already listed here`);

      const [m] = await tx.insert(memberships).values({ orgId: org.id, doctorId: existing.id, role: 'doctor', status: 'invited', invitedBy: userId }).returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'doctor.invite', entity: 'doctor', entityId: existing.id });
      if (existing.userId) {
        this.notifications.sendLater(existing.phone, `Chamberline: ${org.name} invited you to join as a doctor. Open the app to accept.`);
      }
      return { outcome: 'invited' as const, membershipId: m.id, doctorId: existing.id, doctorName: existing.name };
    });
  }

  /** Ends a doctor's membership. The centre keeps its patient records; the doctor keeps their account. */
  endMembership(org: OrgContext, userId: string, membershipId: string) {
    return this.db.tenant(org.id, async (tx) => {
      const [row] = await tx
        .update(memberships)
        .set({ status: 'ended' })
        .where(and(eq(memberships.id, membershipId), eq(memberships.role, 'doctor')))
        .returning({ id: memberships.id });
      if (!row) throw new NotFoundException('Doctor not found here');
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'doctor.remove', entity: 'membership', entityId: membershipId });
      return { ok: true };
    });
  }

  /** A centre may edit an unclaimed profile it created. A claimed profile belongs to the doctor. */
  async updateInOrg(org: OrgContext, userId: string, doctorId: string, input: Partial<Omit<DoctorInput, 'bmdcNumber'>>) {
    return this.db.system.transaction(async (tx) => {
      const [doctor] = await tx.select().from(doctors).where(eq(doctors.id, doctorId));
      if (!doctor) throw new NotFoundException('Doctor not found');
      if (doctor.userId || doctor.createdByOrgId !== org.id) {
        throw new ForbiddenException('Only the doctor can change a profile they have claimed');
      }
      const [row] = await tx.update(doctors).set(input).where(eq(doctors.id, doctorId)).returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'doctor.update', entity: 'doctor', entityId: doctorId });
      return row;
    });
  }

  // ---------- Doctor side ----------

  async profileFor(userId: string) {
    const [row] = await this.db.system.select().from(doctors).where(eq(doctors.userId, userId));
    return row ?? null;
  }

  /** Runs during individual doctor sign-up, inside the sign-up transaction. */
  async matchOnSignup(
    tx: Parameters<Parameters<DatabaseService['system']['transaction']>[0]>[0],
    user: { id: string; phone: string },
    input: Omit<DoctorInput, 'phone'>,
  ): Promise<DoctorSignupResult> {
    const [existing] = await tx
      .select({ doctor: doctors, orgName: organizations.name })
      .from(doctors)
      .leftJoin(organizations, eq(organizations.id, doctors.createdByOrgId))
      .where(eq(doctors.bmdcNumber, input.bmdcNumber));

    if (!existing) {
      const [doctor] = await tx
        .insert(doctors)
        .values({ ...input, phone: user.phone, userId: user.id, claimedAt: new Date() })
        .returning({ id: doctors.id });
      return { status: 'created', doctorId: doctor.id };
    }

    const { doctor } = existing;
    if (doctor.userId) {
      const [c] = await tx.insert(claimRequests).values({ doctorId: doctor.id, userId: user.id, reason: 'bmdc_already_claimed' }).returning();
      return { status: 'pending_review', claimId: c.id, reason: 'bmdc_already_claimed' };
    }
    if (doctor.phone !== user.phone) {
      const [c] = await tx.insert(claimRequests).values({ doctorId: doctor.id, userId: user.id, reason: 'phone_mismatch' }).returning();
      return { status: 'pending_review', claimId: c.id, reason: 'phone_mismatch' };
    }
    const [c] = await tx.insert(claimRequests).values({ doctorId: doctor.id, userId: user.id, reason: 'confirm_match' }).returning();
    return { status: 'claim_available', claimId: c.id, doctorName: doctor.name, addedBy: existing.orgName };
  }

  async myClaims(userId: string) {
    return this.db.system
      .select({
        id: claimRequests.id,
        reason: claimRequests.reason,
        status: claimRequests.status,
        doctorName: doctors.name,
        bmdcNumber: doctors.bmdcNumber,
        addedBy: organizations.name,
        createdAt: claimRequests.createdAt,
      })
      .from(claimRequests)
      .innerJoin(doctors, eq(doctors.id, claimRequests.doctorId))
      .leftJoin(organizations, eq(organizations.id, doctors.createdByOrgId))
      .where(and(eq(claimRequests.userId, userId), eq(claimRequests.status, 'pending')))
      .orderBy(desc(claimRequests.createdAt));
  }

  /** "Is this you?" answered yes: link the centre-made profile to this login. */
  async confirmClaim(userId: string, claimId: string) {
    return this.db.system.transaction(async (tx) => {
      const [row] = await tx
        .select({ claim: claimRequests, doctor: doctors, userPhone: users.phone })
        .from(claimRequests)
        .innerJoin(doctors, eq(doctors.id, claimRequests.doctorId))
        .innerJoin(users, eq(users.id, claimRequests.userId))
        .where(and(eq(claimRequests.id, claimId), eq(claimRequests.userId, userId)));
      if (!row || row.claim.status !== 'pending' || row.claim.reason !== 'confirm_match') throw new NotFoundException('Nothing to confirm');
      if (row.doctor.userId) throw new ConflictException('This profile is already linked to an account');
      if (row.doctor.phone !== row.userPhone) throw new BadRequestException('The phone number on the profile changed. A Chamberline admin will check it.');
      const [mine] = await tx.select({ id: doctors.id }).from(doctors).where(eq(doctors.userId, userId));
      if (mine) throw new ConflictException('You already have a doctor profile');

      await tx.update(doctors).set({ userId, claimedAt: new Date() }).where(eq(doctors.id, row.doctor.id));
      await tx.update(claimRequests).set({ status: 'approved', reviewedAt: new Date() }).where(eq(claimRequests.id, claimId));
      if (row.doctor.createdByOrgId) {
        await this.audit.record(tx, { orgId: row.doctor.createdByOrgId, actorUserId: userId, action: 'doctor.claim', entity: 'doctor', entityId: row.doctor.id });
        await this.notifyOwners(tx, row.doctor.createdByOrgId, `Chamberline: Dr. ${row.doctor.name} has claimed the profile you created and can now see their schedule.`);
      }
      return { doctorId: row.doctor.id };
    });
  }

  /** "Is this you?" answered no. The BMDC number is still taken, so a Chamberline admin sorts it out. */
  async declineClaim(userId: string, claimId: string) {
    const [row] = await this.db.system
      .update(claimRequests)
      .set({ reason: 'declined_match' })
      .where(and(eq(claimRequests.id, claimId), eq(claimRequests.userId, userId), eq(claimRequests.status, 'pending')))
      .returning({ id: claimRequests.id });
    if (!row) throw new NotFoundException('Nothing to decline');
    return { status: 'pending_review' as const };
  }

  /** Every sitting of this doctor across all organizations, for the doctor's own one-view schedule. No patient data. */
  async mySessions(userId: string, from: string, to: string) {
    const profile = await this.profileFor(userId);
    if (!profile) return [];
    const active = await this.db.system
      .select({ orgId: memberships.orgId })
      .from(memberships)
      .where(and(eq(memberships.doctorId, profile.id), eq(memberships.status, 'active')));
    const orgIds = active.map((a) => a.orgId);
    if (orgIds.length === 0) return [];
    return this.db.system
      .select({
        id: sessions.id,
        orgId: sessions.orgId,
        orgName: organizations.name,
        chamberName: chambers.name,
        chamberArea: chambers.area,
        date: sessions.date,
        startTime: sessions.startTime,
        endTime: sessions.endTime,
        status: sessions.status,
        cap: sessions.cap,
        booked: sql<number>`(select count(*)::int from ${serials} s where s.session_id = ${sessions.id} and s.status <> 'cancelled')`,
      })
      .from(sessions)
      .innerJoin(organizations, eq(organizations.id, sessions.orgId))
      .innerJoin(chambers, eq(chambers.id, sessions.chamberId))
      .where(and(eq(sessions.doctorId, profile.id), inArray(sessions.orgId, orgIds), between(sessions.date, from, to)))
      .orderBy(asc(sessions.date), asc(sessions.startTime));
  }

  async updateOwnProfile(userId: string, input: { name?: string; specialty?: string | null; qualifications?: string | null }) {
    const [row] = await this.db.system.update(doctors).set(input).where(eq(doctors.userId, userId)).returning();
    if (!row) throw new NotFoundException('You have no doctor profile yet');
    return row;
  }

  private async notifyOwners(tx: Parameters<Parameters<DatabaseService['system']['transaction']>[0]>[0], orgId: string, text: string) {
    const owners = await tx
      .select({ phone: users.phone })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.orgId, orgId), inArray(memberships.role, ['owner', 'centre_admin']), eq(memberships.status, 'active'), isNull(memberships.doctorId)));
    for (const o of owners) this.notifications.sendLater(o.phone, text);
  }
}
