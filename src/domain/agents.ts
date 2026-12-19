import type { Queryable } from '../db.js';
import { badRequest, notFound } from './errors.js';
import { defaultCurrency } from './reports.js';

/** Largest single wallet change a person may record, in the operator's currency. */
export const MAX_WALLET_ADJUSTMENT = 10_000_000;

export interface AgentRow {
  id: string;
  name: string;
  email: string;
  active: boolean;
  balance: number;
  vouchers: number;
  createdAt: Date;
}

export interface WalletEntryRow {
  id: number;
  kind: 'top_up' | 'voucher_batch' | 'adjustment';
  amount: number;
  note: string | null;
  batchId: string | null;
  createdAt: Date;
  createdBy: string | null;
}

/** What an agent's float currently holds (can be negative after a manual correction). */
export async function walletBalance(q: Queryable, tenantId: string, staffId: string): Promise<number> {
  const r = await q.query<{ balance: number }>(
    `select coalesce(sum(amount), 0)::bigint as balance
       from agent_wallet_entries where tenant_id = $1 and staff_id = $2`,
    [tenantId, staffId],
  );
  return Number(r.rows[0]?.balance ?? 0);
}

async function requireAgent(q: Queryable, tenantId: string, staffId: string) {
  const r = await q.query<{ id: string; name: string; email: string; active: boolean; created_at: Date }>(
    `select id, name, email, active, created_at from staff
      where id = $1 and tenant_id = $2 and role = 'agent'`,
    [staffId, tenantId],
  );
  if (!r.rows[0]) throw notFound('Agent');
  return r.rows[0];
}

/** Agents of this operator with their wallet balance and how many vouchers they have been issued. */
export async function listAgents(q: Queryable, tenantId: string): Promise<AgentRow[]> {
  const r = await q.query<any>(
    `select s.id, s.name, s.email, s.active, s.created_at,
            coalesce(w.balance, 0)::bigint as balance,
            coalesce(v.vouchers, 0)::int as vouchers
       from staff s
       left join (
         select staff_id, sum(amount) as balance
           from agent_wallet_entries where tenant_id = $1 group by staff_id
       ) w on w.staff_id = s.id
       left join (
         select b.created_by, count(v.id) as vouchers
           from voucher_batches b join vouchers v on v.batch_id = b.id
          where b.tenant_id = $1 group by b.created_by
       ) v on v.created_by = s.id
      where s.tenant_id = $1 and s.role = 'agent'
      order by s.name`,
    [tenantId],
  );
  return r.rows.map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    active: row.active,
    balance: Number(row.balance),
    vouchers: row.vouchers,
    createdAt: row.created_at,
  }));
}

/** One agent's wallet: current balance, recent entries and a short sales summary. */
export async function getWallet(q: Queryable, tenantId: string, staffId: string, limit = 50) {
  const agent = await requireAgent(q, tenantId, staffId);
  const entries = await q.query<any>(
    `select e.id, e.kind, e.amount, e.note, e.batch_id as "batchId", e.created_at as "createdAt", s.name as "createdBy"
       from agent_wallet_entries e
       left join staff s on s.id = e.created_by
      where e.tenant_id = $1 and e.staff_id = $2
      order by e.created_at desc, e.id desc
      limit $3`,
    [tenantId, staffId, limit],
  );
  const stats = await q.query<any>(
    `select
       (select count(*)::int from voucher_batches where tenant_id = $1 and created_by = $2) as batches,
       (select count(*)::int from vouchers v join voucher_batches b on b.id = v.batch_id
         where v.tenant_id = $1 and b.created_by = $2) as issued,
       (select count(*)::int from vouchers v join voucher_batches b on b.id = v.batch_id
         where v.tenant_id = $1 and b.created_by = $2 and v.status = 'redeemed') as redeemed,
       (select coalesce(-sum(amount), 0)::bigint from agent_wallet_entries
         where tenant_id = $1 and staff_id = $2 and kind = 'voucher_batch') as spent,
       (select coalesce(sum(amount), 0)::bigint from agent_wallet_entries
         where tenant_id = $1 and staff_id = $2 and kind = 'top_up') as "toppedUp",
       (select coalesce(sum(p.price), 0)::bigint
          from vouchers v
          join voucher_batches b on b.id = v.batch_id
          join plans p on p.id = v.plan_id
         where v.tenant_id = $1 and b.created_by = $2 and v.status = 'redeemed') as "redeemedValue"`,
    [tenantId, staffId],
  );
  const s = stats.rows[0]!;
  const balance = await walletBalance(q, tenantId, staffId);
  const currency = await defaultCurrency(q, tenantId);
  return {
    staffId,
    name: agent.name,
    balance,
    currency,
    summary: {
      batches: Number(s.batches),
      issued: Number(s.issued),
      redeemed: Number(s.redeemed),
      spent: Number(s.spent),
      toppedUp: Number(s.toppedUp),
      redeemedValue: Number(s.redeemedValue),
    },
    entries: entries.rows.map(
      (row): WalletEntryRow => ({
        id: Number(row.id),
        kind: row.kind,
        amount: Number(row.amount),
        note: row.note,
        batchId: row.batchId,
        createdAt: row.createdAt,
        createdBy: row.createdBy,
      }),
    ),
  };
}

/**
 * Adds or removes money from an agent's wallet. A positive amount records money the agent paid
 * the operator; a negative amount corrects a mistake. The agent row is locked first so two
 * changes at once cannot interleave.
 */
export async function adjustWallet(
  q: Queryable,
  tenantId: string,
  staffId: string,
  input: { amount: number; note?: string | null },
  createdBy: string | null,
): Promise<{ balance: number; entry: WalletEntryRow }> {
  if (!Number.isInteger(input.amount) || input.amount === 0) {
    throw badRequest('invalid_amount', 'Enter an amount that is not zero');
  }
  if (Math.abs(input.amount) > MAX_WALLET_ADJUSTMENT) {
    throw badRequest('invalid_amount', 'That amount is too large for one change');
  }
  const agent = await requireAgent(q, tenantId, staffId);
  await q.query('select id from staff where id = $1 for update', [agent.id]);
  const kind = input.amount > 0 ? 'top_up' : 'adjustment';
  const r = await q.query<any>(
    `insert into agent_wallet_entries (tenant_id, staff_id, kind, amount, note, created_by)
     values ($1, $2, $3, $4, $5, $6)
     returning id, kind, amount, note, created_at`,
    [tenantId, staffId, kind, input.amount, input.note?.trim() || null, createdBy],
  );
  const row = r.rows[0]!;
  const balance = await walletBalance(q, tenantId, staffId);
  return {
    balance,
    entry: {
      id: Number(row.id),
      kind: row.kind,
      amount: Number(row.amount),
      note: row.note,
      batchId: null,
      createdAt: row.created_at,
      createdBy,
    },
  };
}