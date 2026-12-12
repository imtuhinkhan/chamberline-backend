import { Injectable } from '@nestjs/common';
import { and, eq, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import { doctors, memberships, organizations } from '../../database/schema';
import type { OrgContext, Role } from './auth.types';

/**
 * Finds what a user may do in each organization: their own staff memberships plus,
 * when they have claimed a doctor profile, that profile's memberships.
 * Runs on the system role because it crosses organizations by design; it only ever
 * returns the caller's own memberships.
 */
@Injectable()
export class MembershipResolver {
  constructor(private readonly db: DatabaseService) {}

  async forUser(userId: string): Promise<OrgContext[]> {
    const rows = await this.db.system
      .select({
        orgId: organizations.id,
        orgType: organizations.type,
        orgName: organizations.name,
        role: memberships.role,
        doctorId: memberships.doctorId,
      })
      .from(memberships)
      .innerJoin(organizations, eq(organizations.id, memberships.orgId))
      .leftJoin(doctors, eq(doctors.id, memberships.doctorId))
      .where(
        and(
          eq(memberships.status, 'active'),
          or(eq(memberships.userId, userId), and(sql`${memberships.doctorId} IS NOT NULL`, eq(doctors.userId, userId))),
        ),
      );

    const byOrg = new Map<string, OrgContext>();
    for (const r of rows) {
      const ctx = byOrg.get(r.orgId) ?? { id: r.orgId, type: r.orgType, name: r.orgName, roles: [] as Role[], doctorId: null };
      if (!ctx.roles.includes(r.role)) ctx.roles.push(r.role);
      if (r.doctorId) ctx.doctorId = r.doctorId;
      byOrg.set(r.orgId, ctx);
    }
    return [...byOrg.values()];
  }

  async inOrg(userId: string, orgId: string): Promise<OrgContext | null> {
    return (await this.forUser(userId)).find((o) => o.id === orgId) ?? null;
  }
}
