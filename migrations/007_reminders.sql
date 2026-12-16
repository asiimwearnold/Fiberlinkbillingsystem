-- SMS renewal reminders. Off by default for every operator, because each text costs money.

create table tenant_settings (
  tenant_id         uuid primary key references tenants(id),
  reminders_enabled boolean not null default false,
  reminder_hours    integer not null default 24 check (reminder_hours between 1 and 168),
  updated_at        timestamptz not null default now()
);

-- A customer can switch reminders off for themselves (portal) or be switched off by staff.
alter table customers add column reminders_enabled boolean not null default true;

alter table subscriptions add column reminder_sent_at timestamptz;
alter table subscriptions add column reminder_attempts integer not null default 0;
alter table subscriptions add column reminder_claimed_at timestamptz;

create index subscriptions_reminder_due on subscriptions (expires_at)
  where status = 'active' and reminder_sent_at is null;
