import { Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { OrgContext } from '../../common/auth/auth.types';
import { DatabaseService } from '../../database/database.service';
import { chambers } from '../../database/schema';
import { AuditService } from '../audit/audit.service';

export interface ChamberInput {
  name: string;
  address?: string | null;
  area?: string | null;
  room?: string | null;
  phone?: string | null;
}

@Injectable()
export class ChambersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  list(org: OrgContext) {
    // No org filter needed: row-level security returns only this organization's chambers.
    return this.db.tenant(org.id, (tx) => tx.select().from(chambers).where(isNull(chambers.archivedAt)).orderBy(asc(chambers.createdAt)));
  }

  create(org: OrgContext, userId: string, input: ChamberInput) {
    return this.db.tenant(org.id, async (tx) => {
      const [row] = await tx.insert(chambers).values({ ...input, orgId: org.id }).returning();
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'chamber.create', entity: 'chamber', entityId: row.id });
      return row;
    });
  }

  update(org: OrgContext, userId: string, id: string, input: Partial<ChamberInput>) {
    return this.db.tenant(org.id, async (tx) => {
      const [row] = await tx.update(chambers).set(input).where(and(eq(chambers.id, id), isNull(chambers.archivedAt))).returning();
      if (!row) throw new NotFoundException('Chamber not found');
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'chamber.update', entity: 'chamber', entityId: id });
      return row;
    });
  }

  archive(org: OrgContext, userId: string, id: string) {
    return this.db.tenant(org.id, async (tx) => {
      const [row] = await tx.update(chambers).set({ archivedAt: new Date() }).where(eq(chambers.id, id)).returning({ id: chambers.id });
      if (!row) throw new NotFoundException('Chamber not found');
      await this.audit.record(tx, { orgId: org.id, actorUserId: userId, action: 'chamber.archive', entity: 'chamber', entityId: id });
      return { ok: true };
    });
  }
}
