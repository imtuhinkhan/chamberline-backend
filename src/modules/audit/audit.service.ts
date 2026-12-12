import { Injectable } from '@nestjs/common';
import { requestMeta } from '../../common/request-context';
import type { Tx } from '../../database/database.service';
import { auditLog } from '../../database/schema';

export interface AuditEntry {
  orgId: string;
  actorUserId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  meta?: Record<string, unknown>;
}

/**
 * Writes to the append-only audit log inside the caller's transaction, so a change and its
 * audit row commit together. Never put clinical text in `meta`.
 */
@Injectable()
export class AuditService {
  async record(tx: Tx, entry: AuditEntry) {
    const { ip, userAgent } = requestMeta();
    await tx.insert(auditLog).values({
      orgId: entry.orgId,
      actorUserId: entry.actorUserId,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      meta: entry.meta ?? null,
      ip,
      userAgent,
    });
  }
}
