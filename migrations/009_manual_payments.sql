-- Payments recorded by staff (for example cash taken at the counter), and receipt numbers
-- for every payment that succeeded. Receipt numbers are per operator: R-000001, R-000002, ...

alter table payments add column recorded_by uuid references staff(id);
alter table payments add column note text;
alter table payments add column receipt_no text;

create unique index payments_receipt_no on payments (tenant_id, receipt_no) where receipt_no is not null;

-- One row per counter and operator, so receipt (and later invoice) numbers never repeat.
create table tenant_counters (
  tenant_id uuid not null references tenants(id),
  kind      text not null,
  value     bigint not null default 0,
  primary key (tenant_id, kind)
);

-- Give already-succeeded payments receipt numbers, in the order they were paid.
with numbered as (
  select id,
         row_number() over (partition by tenant_id order by coalesce(completed_at, created_at), id) as n
    from payments
   where status = 'succeeded'
)
update payments p
   set receipt_no = 'R-' || lpad(numbered.n::text, 6, '0')
  from numbered
 where numbered.id = p.id;

insert into tenant_counters (tenant_id, kind, value)
select tenant_id, 'payment_receipt', count(*)
  from payments
 where status = 'succeeded'
 group by tenant_id;