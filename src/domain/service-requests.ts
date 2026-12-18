import type { Queryable } from '../db.js';
import { AppError, badRequest, notFound } from './errors.js';
import { normalizePhone } from './util.js';

export const SERVICE_REQUEST_STATUSES = ['new', 'contacted', 'closed'] as const;
export type ServiceRequestStatus = (typeof SERVICE_REQUEST_STATUSES)[number];

/** Limits stop one number (or one operator) flooding the inbox from the public page. */
export const MAX_REQUESTS_PER_PHONE_PER_DAY = 3;
export const MAX_REQUESTS_PER_TENANT_PER_DAY = 200;

export interface NewServiceRequest {
  service: 'fiber_installation';
  name?: string | null;
  phone: string;
  location: string;
  notes?: string | null;
}

export async function createServiceRequest(q: Queryable, tenantId: string, input: NewServiceRequest) {
  const phone = normalizePhone(input.phone);
  if (!phone) throw badRequest('invalid_phone', 'Enter a valid Uganda mobile number');
  const location = input.location.trim();
  if (location.length < 2) throw badRequest('invalid_location', 'Tell us where the installation is needed');

  const phoneToday = await q.query<{ n: number }>(
    `select count(*)::int as n from service_requests
      where tenant_id = $1 and phone = $2 and created_at > now() - interval '24 hours'`,
    [tenantId, phone],
  );
  if (phoneToday.rows[0]!.n >= MAX_REQUESTS_PER_PHONE_PER_DAY) {
    throw new AppError(429, 'too_many_requests', 'We already have requests for this number today. Please wait or call us.');
  }

  const tenantToday = await q.query<{ n: number }>(
    `select count(*)::int as n from service_requests
      where tenant_id = $1 and created_at > now() - interval '24 hours'`,
    [tenantId],
  );
  if (tenantToday.rows[0]!.n >= MAX_REQUESTS_PER_TENANT_PER_DAY) {
    throw new AppError(429, 'too_many_requests', 'Requests are very busy right now. Please try again later or call us.');
  }

  const r = await q.query<{ id: string }>(
    `insert into service_requests (tenant_id, service, name, phone, location, notes)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [tenantId, input.service, input.name?.trim() || null, phone, location, input.notes?.trim() || null],
  );
  return { id: r.rows[0]!.id, status: 'new' as const };
}

export async function listServiceRequests(
  q: Queryable,
  tenantId: string,
  filter: { status?: ServiceRequestStatus | null; limit: number; offset: number },
) {
  const r = await q.query(
    `select id, service, name, phone, location, notes, status,
            created_at as "createdAt", updated_at as "updatedAt"
       from service_requests
      where tenant_id = $1 and ($2::text is null or status = $2)
      order by created_at desc limit $3 offset $4`,
    [tenantId, filter.status ?? null, filter.limit, filter.offset],
  );
  return r.rows;
}

export async function setServiceRequestStatus(
  q: Queryable,
  tenantId: string,
  id: string,
  status: ServiceRequestStatus,
) {
  const r = await q.query<{ id: string; status: string }>(
    `update service_requests set status = $3, updated_at = now()
      where id = $1 and tenant_id = $2
      returning id, status`,
    [id, tenantId, status],
  );
  if (!r.rows[0]) throw notFound('Request');
  return r.rows[0];
}
