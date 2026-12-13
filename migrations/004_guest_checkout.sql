alter table payments
  add column guest_checkout boolean not null default false,
  add column guest_access_sms_sent_at timestamptz,
  add column guest_access_sms_claimed_at timestamptz,
  add column guest_access_sms_attempts integer not null default 0 check (guest_access_sms_attempts >= 0);

create index payments_guest_delivery
  on payments (created_at)
  where guest_checkout and status = 'succeeded' and guest_access_sms_sent_at is null;
