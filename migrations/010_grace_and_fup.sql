-- Grace period (slow WiFi after a plan ends) and throttling after a data cap.
-- Data limits may now be above 4 GB; those plans are counted by the app and need a slower
-- speed to fall back to, because the router's own counter is a 32-bit number.

alter table plans
  add column grace_minutes integer not null default 0 check (grace_minutes between 0 and 10080),
  add column throttle_rate text
    check (throttle_rate is null or throttle_rate ~ '^[0-9]+[kKmM]?/[0-9]+[kKmM]?$');

alter table plans drop constraint plans_data_cap_max;
alter table plans add constraint plans_data_cap_max check (data_cap_mb is null or data_cap_mb <= 1048576);

-- 'grace' is the slow window after a paid plan ends, before access is finally removed.
alter table subscriptions drop constraint subscriptions_status_check;
alter table subscriptions add constraint subscriptions_status_check
  check (status in ('active', 'queued', 'grace', 'expired', 'cancelled'));

alter table subscriptions
  add column grace_until timestamptz,
  add column data_cap_applied_at timestamptz,
  add constraint subscriptions_grace_window check (grace_until is null or grace_until > expires_at);

create index subscriptions_grace_due on subscriptions (grace_until) where status = 'grace';
