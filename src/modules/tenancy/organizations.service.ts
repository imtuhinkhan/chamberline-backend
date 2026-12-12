import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { slugify } from '../../common/random';
import { DatabaseService, type Tx } from '../../database/database.service';
import { doctors, memberships, organizations } from '../../database/schema';
import { AuditService } from '../audit/audit.service';

export interface OrgInput {
  name: string;
  address?: string | null;
  area?: string | null;
  phone?: string | null;
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** Creates an organization owned by the user. A practice also lists the owner as its doctor. */
  async create(userId: string, type: 'practice' | 'centre', input: OrgInput, tx?: Tx) {
    const run = async (t: Tx) => {
      let doctorId: string | null = null;
      if (type === 'practice') {
        const [doctor] = await t.select({ id: doctors.id }).from(doctors).where(eq(doctors.userId, userId));
        if (!doctor) throw new BadRequestException('Only a doctor can open a practice. Finish your doctor profile first.');
        doctorId = doctor.id;
      }
      const [org] = await t
        .insert(organizations)
        .values({ type, name: input.name, slug: slugify(input.name), address: input.address, area: input.area, phone: input.phone, createdBy: userId })
        .returning();
      await t.insert(memberships).values({ orgId: org.id, userId, role: 'owner', status: 'active' });
      if (doctorId) await t.insert(memberships).values({ orgId: org.id, doctorId, role: 'doctor', status: 'active' });
      await this.audit.record(t, { orgId: org.id, actorUserId: userId, action: 'organization.create', entity: 'organization', entityId: org.id, meta: { type } });
      return org;
    };
    return tx ? run(tx) : this.db.system.transaction(run);
  }

  async get(org: OrgContext) {
    const [row] = await this.db.app.select().from(organizations).where(eq(organizations.id, org.id));
    if (!row) throw new NotFoundException();
    return { ...row, myRoles: org.roles, myDoctorId: org.doctorId };
  }

  /** organizations is a global table the app role can only read, so updates go through the system role after the guard checked the admin role. */
  async update(org: OrgContext, userId: string, input: Partial<OrgInput>) {
    return this.db.system.transaction(async (t) => {
      const [row] = await t.update(organizations).set(input).where(eq(organizations.id, org.id)).returning();
      await this.audit.record(t, { orgId: org.id, actorUserId: userId, action: 'organization.update', entity: 'organization', entityId: org.id });
      return row;
    });
  }
}
