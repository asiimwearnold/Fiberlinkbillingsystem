-- Core application tables. Every table except tenants carries tenant_id.

create table tenants (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,29}$'),
  name        text not null,
  status      text not null default 'active' check (status in ('active', 'suspended')),
  created_at  timestamptz not null default now()
);

create table staff (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  email         text not null,
  name          text not null,
  role          text not null check (role in ('owner', 'manager', 'support', 'agent', 'viewer')),
  password_hash text not null,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (tenant_id, email)
);

create table api_keys (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  name         text not null,
  key_prefix   text not null,
  key_hash     text not null unique,
  scopes       text[] not null,
  created_by   uuid references staff(id),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

create table plans (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null references tenants(id),
  name                  text not null,
  price                 integer not null check (price >= 0),
  currency              text not null default 'UGX',
  duration_minutes      integer not null check (duration_minutes > 0),
  rate_limit            text check (rate_limit is null or rate_limit ~ '^[0-9]+[kKmM]?/[0-9]+[kKmM]?$'),
  data_cap_mb           integer check (data_cap_mb is null or data_cap_mb > 0),
  shared_users          integer not null default 1 check (shared_users >= 1),
  max_free_per_customer integer check (max_free_per_customer is null or max_free_per_customer >= 1),
  active                boolean not null default true,
  created_at            timestamptz not null default now(),
  unique (tenant_id, name)
);

create table customers (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id),
  phone            text not null,
  name             text,
  hotspot_password text not null,
  created_at       timestamptz not null default now(),
  unique (tenant_id, phone)
);

create table payments (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  customer_id  uuid not null references customers(id),
  plan_id      uuid not null references plans(id),
  provider     text not null,
  provider_ref text,
  amount       integer not null check (amount >= 0),
  currency     text not null,
  status       text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  created_at   timestamptz not null default now(),
  completed_at timestamptz,
  raw          jsonb,
  unique (provider, provider_ref)
);

create table voucher_batches (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  plan_id    uuid not null references plans(id),
  created_by uuid references staff(id),
  note       text,
  quantity   integer not null check (quantity > 0),
  created_at timestamptz not null default now()
);

create table vouchers (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  batch_id    uuid not null references voucher_batches(id),
  plan_id     uuid not null references plans(id),
  code        text not null unique,
  status      text not null default 'unused' check (status in ('unused', 'redeemed', 'void')),
  redeemed_at timestamptz,
  redeemed_by uuid references customers(id),
  created_at  timestamptz not null default now()
);
create index vouchers_tenant_status on vouchers (tenant_id, status);

create table subscriptions (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  customer_id uuid not null references customers(id),
  plan_id     uuid not null references plans(id),
  starts_at   timestamptz not null,
  expires_at  timestamptz not null,
  status      text not null default 'active' check (status in ('active', 'queued', 'expired', 'cancelled')),
  source      text not null check (source in ('payment', 'voucher', 'admin', 'free')),
  payment_id  uuid unique references payments(id),
  voucher_id  uuid unique references vouchers(id),
  created_at  timestamptz not null default now(),
  check (expires_at > starts_at)
);
create index subscriptions_customer on subscriptions (tenant_id, customer_id, status);
create unique index one_active_subscription_per_customer on subscriptions (customer_id) where status = 'active';

create table audit_log (
  id          bigserial primary key,
  tenant_id   uuid references tenants(id),
  actor_type  text not null,
  actor_id    text,
  action      text not null,
  entity      text,
  entity_id   text,
  meta        jsonb,
  created_at  timestamptz not null default now()
);
create index audit_log_tenant_time on audit_log (tenant_id, created_at desc);
