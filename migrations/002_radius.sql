-- Tables FreeRADIUS reads through its SQL module. If you imported FreeRADIUS's own
-- PostgreSQL schema first, these statements do nothing.

create table if not exists radcheck (
  id        bigserial primary key,
  username  varchar(64) not null default '',
  attribute varchar(64) not null default '',
  op        char(2) not null default '==',
  value     varchar(253) not null default ''
);
create index if not exists radcheck_username on radcheck (username, attribute);

create table if not exists radreply (
  id        bigserial primary key,
  username  varchar(64) not null default '',
  attribute varchar(64) not null default '',
  op        char(2) not null default '=',
  value     varchar(253) not null default ''
);
create index if not exists radreply_username on radreply (username, attribute);

-- Start of each customer's current usage window; the data-cap counter reads this.
create table if not exists app_radius_windows (
  username  varchar(64) primary key,
  starts_at timestamptz not null
);
