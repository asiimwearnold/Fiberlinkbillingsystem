-- Sites and routers. A router's address is what FreeRADIUS sees as the client, and one
-- FreeRADIUS server has one client list, so an address can belong to only one operator.

create table sites (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  name       text not null,
  notes      text,
  created_at timestamptz not null default now(),
  unique (tenant_id, name)
);

create table routers (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  site_id    uuid references sites(id) on delete set null,
  name       text not null,
  nas_ip     text not null unique,
  created_at timestamptz not null default now(),
  unique (tenant_id, name)
);
create index routers_tenant on routers (tenant_id);
