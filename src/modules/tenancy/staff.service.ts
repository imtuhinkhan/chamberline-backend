import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, isNull, ne, or } from 'drizzle-orm';
import type { OrgContext, Role } from '../../common/auth/auth.types';
import { DatabaseService } from '../../database/database.service';
import { doctors, memberships, organizations, users } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

export type StaffRole = Extract<Role, 'centre_admin' | 'assistant' | 'front_desk'>;

/** Staff memberships (everyone who is not a doctor) and invitations to join an organization. */
@Injectable()
export class StaffService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  list(org: OrgContext) {
    return this.db.tenant(org.id, (tx) =>
      tx
        .select({
          membershipId: memberships.id,
          role: memberships.role,
          status: memberships.status,
          userId: memberships.userId,
          name: users.name,
          phone: users.phone,
          invitedName: memberships.invitedName,
          invitedPhone: memberships.invitedPhone,
          createdAt: memberships.createdAt,
        })
        .from(memberships)
        .leftJoin(users, eq(users.id, memberships.userId))
        .where(and(ne(memberships.role, 'doctor'), ne(memberships.status, 'ended')))
        .orderBy(asc(memberships.createdAt)),
    );
  }

  async invite(org: OrgContext, userId: string, input: { phone: string; name: string; role: StaffRole }) {
    if (input.role === 'centre_admin' && org.type !== 'centre') throw new BadRequestException('Only a centre has centre admins');
    return this.db.system.transaction(async (tx) => {
      const [existingUser] = await tx.select({ id: users.id }).from(users).where(eq(users.phone, input.phone));
      const [dupe] = await tx
        .select({ id: memberships.id })
        .from(memberships)
        .where(
          and(
            eq(memberships.orgId, org.id),
            ne(memberships.status, 'ended'),
            ne(memberships.role, 'doctor'),
            existingUser ? eq(memberships.userId, existingUser.id) : eq(memberships.invitedPhone, input.phone),
          ),
        );
      if (dupe) throw new ConflictException('This person is already on your team');

      const [m] = await tx
        .insert(memberships)
        .values({
          orgId: org.id,
          userId: existingUser?.id ?? null,
          invitedPhone: input.phone,
          invitedName: input.name,
          role: input.role,
          status: 'invited',
          invitedBy: userId,
        })
        .returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'staff.invite', entity: 'membership', entityId: m.id, meta: { role: input.role } });
      this.notifications.sendLater(input.phone, `Chamberline: ${org.name} invited you to join their team. Sign in with this number to accept.`);
      return m;
    });
  }

  remove(org: OrgContext, userId: string, membershipId: string) {
    return this.db.tenant(org.id, async (tx) => {
      const [target] = await tx.select().from(memberships).where(eq(memberships.id, membershipId));
      if (!target || target.role === 'doctor') throw new NotFoundException('Team member not found');
      if (target.role === 'owner') throw new ForbiddenException('The owner cannot be removed');
      await tx.update(memberships).set({ status: 'ended' }).where(eq(memberships.id, membershipId));
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'staff.remove', entity: 'membership', entityId: membershipId });
      return { ok: true };
    });
  }

  // ---------- Invitations addressed to me ----------

  async invitationsFor(userId: string) {
    const [me] = await this.db.system.select({ phone: users.phone }).from(users).where(eq(users.id, userId));
    const [doctor] = await this.db.system.select({ id: doctors.id }).from(doctors).where(eq(doctors.userId, userId));
    return this.db.system
      .select({
        id: memberships.id,
        role: memberships.role,
        orgId: organizations.id,
        orgName: organizations.name,
        orgType: organizations.type,
        createdAt: memberships.createdAt,
      })
      .from(memberships)
      .innerJoin(organizations, eq(organizations.id, memberships.orgId))
      .where(
        and(
          eq(memberships.status, 'invited'),
          or(
            eq(memberships.userId, userId),
            and(isNull(memberships.userId), isNull(memberships.doctorId), eq(memberships.invitedPhone, me?.phone ?? '')),
            doctor ? eq(memberships.doctorId, doctor.id) : undefined,
          ),
        ),
      );
  }

  async respond(userId: string, membershipId: string, accept: boolean) {
    const mine = await this.invitationsFor(userId);
    const invite = mine.find((i) => i.id === membershipId);
    if (!invite) throw new NotFoundException('Invitation not found');
    return this.db.system.transaction(async (tx) => {
      const [m] = await tx.select().from(memberships).where(eq(memberships.id, membershipId));
      await tx
        .update(memberships)
        .set(accept ? { status: 'active', userId: m.doctorId ? m.userId : userId } : { status: 'ended' })
        .where(eq(memberships.id, membershipId));
      await this.audit.record(tx, {
        orgId: invite.orgId,
        actorUserId: userId,
        action: accept ? 'invitation.accept' : 'invitation.decline',
        entity: 'membership',
        entityId: membershipId,
      });
      return { ok: true, orgId: invite.orgId };
    });
  }
}
