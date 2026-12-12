-- Customer portal phone verification, per-operator payment provider settings,
-- and bookkeeping for confirming mobile money payments.

create table otp_codes (
  id          bigserial primary key,
  tenant_id   uuid not null references tenants(id),
  phone       text not null,
  code_hash   text not null,
  expires_at  timestamptz not null,
  attempts    integer not null default 0,
  consumed_at timestamptz,
  created_at  timestamptz not null default now()
);
create index otp_lookup on otp_codes (tenant_id, phone, created_at desc);

create table payment_provider_configs (
  tenant_id  uuid not null references tenants(id),
  provider   text not null,
  config_enc text not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, provider)
);

alter table payments add column last_checked_at timestamptz;
alter table payments drop constraint payments_status_check;
alter table payments add constraint payments_status_check
  check (status in ('pending', 'succeeded', 'failed', 'review'));
create index payments_pending on payments (created_at) where status = 'pending';

-- FreeRADIUS counts data in a 32-bit field, so caps above about 4 GB cannot be enforced.
alter table plans add constraint plans_data_cap_max check (data_cap_mb is null or data_cap_mb <= 4000);
