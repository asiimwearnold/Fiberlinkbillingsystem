import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';

export interface NetlifyLambdaEvent {
  httpMethod: string;
  path: string;
  rawUrl?: string;
  rawQuery?: string;
  headers?: Record<string, string | undefined>;
  multiValueHeaders?: Record<string, string[] | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}

export interface NetlifyLambdaResponse {
  statusCode: number;
  headers: Record<string, string>;
  multiValueHeaders?: Record<string, string[]>;
  body: string;
  isBase64Encoded: false;
}

const FUNCTION_PREFIX = '/.netlify/functions/api';

function requestUrl(event: NetlifyLambdaEvent): string {
  const parsed = new URL(event.rawUrl ?? event.path, 'https://netlify-function.invalid');
  let pathname = parsed.pathname;
  if (pathname === FUNCTION_PREFIX) pathname = '/';
  else if (pathname.startsWith(`${FUNCTION_PREFIX}/`)) pathname = pathname.slice(FUNCTION_PREFIX.length);
  const search = parsed.search || (event.rawQuery ? `?${event.rawQuery.replace(/^\?/, '')}` : '');
  return `${pathname}${search}`;
}

function requestHeaders(event: NetlifyLambdaEvent): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers[name] = value;
  }
  for (const [name, values] of Object.entries(event.multiValueHeaders ?? {})) {
    if (values?.length) headers[name] = values.join(', ');
  }
  return headers;
}

/**
 * The visitor's real address, which Netlify sets itself. Without it every request would look like
 * it came from 127.0.0.1, and the per-visitor rate limits would turn into one shared limit.
 * X-Forwarded-For is deliberately ignored because a visitor can write anything in it.
 */
export function clientAddress(event: NetlifyLambdaEvent): string | undefined {
  const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  for (const name of ['x-nf-client-connection-ip', 'client-ip']) {
    const value = headers[name]?.trim();
    if (value && isIP(value)) return value;
  }
  return undefined;
}

export function createNetlifyHandler(app: FastifyInstance) {
  return async (event: NetlifyLambdaEvent): Promise<NetlifyLambdaResponse> => {
    const payload = event.body == null
      ? undefined
      : event.isBase64Encoded
        ? Buffer.from(event.body, 'base64')
        : event.body;
    const result = await app.inject({
      method: event.httpMethod,
      url: requestUrl(event),
      headers: requestHeaders(event),
      payload,
      remoteAddress: clientAddress(event),
    });

    const headers: Record<string, string> = {};
    const multiValueHeaders: Record<string, string[]> = {};
    for (const [name, value] of Object.entries(result.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) multiValueHeaders[name] = value.map(String);
      else headers[name] = String(value);
    }

    return {
      statusCode: result.statusCode,
      headers,
      ...(Object.keys(multiValueHeaders).length ? { multiValueHeaders } : {}),
      body: result.body,
      isBase64Encoded: false,
    };
  };
}
