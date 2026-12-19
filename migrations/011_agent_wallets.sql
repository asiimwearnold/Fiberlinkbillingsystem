-- Reseller (agent) wallets. An agent tops up a float with the operator and voucher batches
-- created by that agent are charged to the float at the plan's agent price (when one is set).

alter table plans add column agent_price integer check (agent_price is null or agent_price >= 0);
alter table voucher_batches add column unit_cost integer check (unit_cost is null or unit_cost >= 0);

create table agent_wallet_entries (
  id         bigserial primary key,
  tenant_id  uuid not null references tenants(id),
  staff_id   uuid not null references staff(id),
  kind       text not null check (kind in ('top_up', 'voucher_batch', 'adjustment')),
  amount     integer not null check (amount <> 0),
  note       text,
  batch_id   uuid references voucher_batches(id),
  created_by uuid references staff(id),
  created_at timestamptz not null default now()
);

create index agent_wallet_tenant_staff on agent_wallet_entries (tenant_id, staff_id, created_at desc, id desc);
create index agent_wallet_batch on agent_wallet_entries (batch_id) where batch_id is not null;
