-- Requests sent from the public hotspot page, such as asking for a fiber installation.

create table service_requests (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  service    text not null default 'fiber_installation' check (service in ('fiber_installation')),
  name       text,
  phone      text not null,
  location   text not null,
  notes      text,
  status     text not null default 'new' check (status in ('new', 'contacted', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index service_requests_tenant_time on service_requests (tenant_id, created_at desc);
create index service_requests_phone on service_requests (tenant_id, phone, created_at desc);
