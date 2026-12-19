export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly context?: {
      method: string;
      url: string;
      responseBody?: string;
      requestId?: string;
      cause?: string;
    },
  ) {
    super(message);
  }
}

export interface ApiOptions {
  getToken: () => string | null;
  /** Called when the server says the saved login is no longer valid. */
  onUnauthorized?: () => void;
  /** Replaced in tests. */
  fetchImpl?: typeof fetch;
}

export function createApi(opts: ApiOptions) {
  async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = opts.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await (opts.fetchImpl ?? fetch)(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (cause) {
      throw new ApiError(0, 'network', 'Could not reach the server. Check your connection and try again.', undefined, {
        method,
        url,
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      if (res.status === 401 && token) opts.onUnauthorized?.();
      const e = json?.error;
      const requestId = res.headers.get('x-nf-request-id') ?? undefined;
      const responseBody = json === null && text
        ? `${text.slice(0, 2_000)}${text.length > 2_000 ? ' [truncated]' : ''}`
        : undefined;
      throw new ApiError(
        res.status,
        e?.code ?? 'error',
        e?.message ?? `Something went wrong (${res.status})`,
        e?.details,
        {
          method,
          url,
          ...(responseBody ? { responseBody } : {}),
          ...(requestId ? { requestId } : {}),
        },
      );
    }
    return json as T;
  }

  /** For downloads such as a CSV file, where the body is not JSON. */
  async function requestText(url: string): Promise<string> {
    const headers: Record<string, string> = { Accept: 'text/csv, text/plain' };
    const token = opts.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await (opts.fetchImpl ?? fetch)(url, { method: 'GET', headers });
    } catch (cause) {
      throw new ApiError(0, 'network', 'Could not reach the server. Check your connection and try again.', undefined, {
        method: 'GET',
        url,
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    }
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401 && token) opts.onUnauthorized?.();
      let e: any = null;
      try {
        e = text ? JSON.parse(text)?.error : null;
      } catch {
        e = null;
      }
      throw new ApiError(res.status, e?.code ?? 'error', e?.message ?? `Something went wrong (${res.status})`, undefined, {
        method: 'GET',
        url,
      });
    }
    return text;
  }

  return {
    get: <T,>(url: string) => request<T>('GET', url),
    getText: (url: string) => requestText(url),
    post: <T,>(url: string, body: unknown = {}) => request<T>('POST', url, body),
    put: <T,>(url: string, body: unknown) => request<T>('PUT', url, body),
    patch: <T,>(url: string, body: unknown) => request<T>('PATCH', url, body),
    del: <T,>(url: string) => request<T>('DELETE', url),
  };
}

export type Api = ReturnType<typeof createApi>;

/** Turns an error into a sentence a person can act on. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'validation_error' && Array.isArray(err.details) && err.details.length) {
      const d = err.details[0] as { path?: string; message?: string };
      return d.path ? `${d.path}: ${d.message}` : String(d.message);
    }
    return err.message;
  }
  return err instanceof Error ? err.message : 'Something went wrong';
}
