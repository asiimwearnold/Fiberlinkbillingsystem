alter table customers add column account_id text;

create unique index customers_tenant_account_id
  on customers (tenant_id, lower(account_id))
  where account_id is not null;

alter table payments add column account_checkout boolean not null default false;

alter table vouchers alter column batch_id drop not null;
alter table vouchers add column payment_id uuid references payments(id);

create unique index vouchers_payment_id
  on vouchers (payment_id)
  where payment_id is not null;
