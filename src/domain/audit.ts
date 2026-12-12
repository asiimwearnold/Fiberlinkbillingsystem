import type { Queryable } from '../db.js';

export interface AuditEntry {
  tenantId: string | null;
  actorType: 'staff' | 'api_key' | 'system' | 'platform';
  actorId?: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  meta?: unknown;
}

export async function audit(q: Queryable, e: AuditEntry): Promise<void> {
  await q.query(
    `insert into audit_log (tenant_id, actor_type, actor_id, action, entity, entity_id, meta)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      e.tenantId,
      e.actorType,
      e.actorId ?? null,
      e.action,
      e.entity ?? null,
      e.entityId ?? null,
      e.meta === undefined ? null : JSON.stringify(e.meta),
    ],
  );
}
