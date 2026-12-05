import { isIP } from 'node:net';

type Context = { params: Promise<{ path: string[] }> };
type Method = 'GET' | 'HEAD' | 'POST' | 'OPTIONS' | 'PUT' | 'DELETE' | 'PATCH';
interface Route {
  path: string;
  /** The methods that the route sends to the API. */
  methods: readonly Method[];
}

const hostProblem = 'The request host must be valid and allowed by DEEP_SPRINTER_WEB_HOSTS.';
const READ: readonly Method[] = ['GET', 'HEAD'];
const WRITE: readonly Method[] = ['POST'];
const MAX_BODY_VARIABLE = 'API_MAX_REQUEST_BODY_BYTES';
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const MAX_CONFIGURABLE_BODY_BYTES = 16 * 1_048_576;
const BODY_LIMIT_DIGITS = /^\d{1,9}$/;
const PROBLEM_TYPE_BASE = 'https://durable-researcher.local/problems';
const PASSED_RESPONSE_HEADERS: readonly string[] = ['Retry-After', 'Location'];

function maxBodyBytesOf(): number | null {
  const value = process.env[MAX_BODY_VARIABLE]?.trim();
  if (!value) return DEFAULT_MAX_BODY_BYTES;
  const parsed = Number(value);
  if (!BODY_LIMIT_DIGITS.test(value) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CONFIGURABLE_BODY_BYTES) {
    return null;
  }
  return parsed;
}

function payloadTooLarge(limitBytes: number, instance: string): Response {
  return Response.json(
    {
      type: `${PROBLEM_TYPE_BASE}/payload_too_large`,
      title: 'Payload Too Large',
      status: 413,
      detail: `The body of the request is above the limit of ${limitBytes} bytes. Send a smaller request.`,
      instance,
    },
    {
      status: 413,
      headers: { 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store', Connection: 'close' },
    },
  );
}

function declaredAboveLimit(request: Request, limitBytes: number): boolean {
  const declared = request.headers.get('Content-Length')?.trim();
  if (declared === undefined || declared === '' || !/^\d+$/.test(declared)) return false;
  return Number(declared) > limitBytes;
}

async function readBoundedBody(request: Request, limitBytes: number): Promise<{ ok: true; body: string } | { ok: false }> {
  if (request.body === null) return { ok: true, body: '' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limitBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false };
    }
    chunks.push(value);
  }
  if (chunks.length === 0) return { ok: true, body: '' };
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, body: new TextDecoder().decode(bytes) };
}

function isAllowedHost(host: string | null): host is string {
  if (host === null) return false;
  const authority = /^(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(host);
  if (!authority || Number(authority[2] ?? 0) > 65535) return false;

  // A host name can have a final dot: `localhost.` and `localhost` are the same host.
  const name = authority[1].toLowerCase();
  const dnsName = name.replace(/\.$/, '');
  if (name.startsWith('[')) {
    if (isIP(name.slice(1, -1)) !== 6) return false;
  } else if (dnsName.length > 253 || dnsName.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return false;
  }
  if (dnsName === 'localhost' || name === '[::1]' || (dnsName.startsWith('127.') && isIP(dnsName) === 4)) return true;
  return (process.env.DEEP_SPRINTER_WEB_HOSTS ?? '').split(',').some((entry) => entry.trim().toLowerCase().replace(/\.$/, '') === dnsName);
}

/** The paths of the API that the web client uses, with the methods of each. A path outside this list gives `null`. */
function routeOf(segments: string[]): Route | null {
  const [resource, id, child, action] = segments;
  if (segments.length === 1) {
    if (resource === 'research-runs') return { path: '/v1/research-runs', methods: WRITE };
    if (resource === 'capabilities') return { path: '/v1/capabilities', methods: READ };
    return null;
  }
  if (resource !== 'research-runs' || !id || id === '.' || id === '..' || /[/\\]/.test(id)) return null;
  const run = `/v1/research-runs/${encodeURIComponent(id)}`;
  if (segments.length === 2) return { path: run, methods: READ };
  if (segments.length === 3 && ['stream', 'events', 'report', 'sources'].includes(child)) return { path: `${run}/${child}`, methods: READ };
  if (segments.length === 4 && child === 'actions' && action === 'cancel') return { path: `${run}/actions/cancel`, methods: WRITE };
  return null;
}

/** RFC 9110: each answer 405 and each answer to OPTIONS has the header `Allow` with the methods of the path. */
function allow(methods: readonly Method[]): string {
  return [...methods, 'OPTIONS'].join(', ');
}

function problem(status: number, title: string, detail: string = title, headers: Record<string, string> = {}): Response {
  return Response.json({ type: 'about:blank', title, status, detail }, {
    status,
    headers: { 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store', ...headers },
  });
}

async function proxy(request: Request, route: Route): Promise<Response> {
  const stream = route.path.endsWith('/stream');
  const events = route.path.endsWith('/events');
  // The API has no handler for HEAD. The route reads the resource with GET and answers with no body.
  const method = request.method === 'HEAD' ? 'GET' : request.method;
  try {
    const target = new URL(process.env.DEEP_SPRINTER_API_URL?.trim() || 'http://127.0.0.1:3001');
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash) {
      return problem(502, 'The research API address is invalid.');
    }
    target.pathname = target.pathname.replace(/\/+$/, '') + route.path;
    for (const name of events ? ['after', 'limit'] : stream ? ['after'] : []) {
      const value = new URL(request.url).searchParams.get(name);
      if (value !== null) target.searchParams.set(name, value);
    }

    const headers = new Headers({ Accept: stream ? 'text/event-stream' : 'application/json, application/problem+json' });
    const key = process.env.DEEP_SPRINTER_API_KEY?.trim();
    if (key) headers.set('Authorization', `Bearer ${key}`);
    for (const name of method === 'POST' ? ['Content-Type', 'Idempotency-Key'] : stream ? ['Last-Event-ID'] : []) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }

    const maxBytes = maxBodyBytesOf();
    if (maxBytes === null) {
      return problem(500, `Invalid ${MAX_BODY_VARIABLE} configuration.`);
    }
    const instance = new URL(request.url).pathname;
    if (declaredAboveLimit(request, maxBytes)) {
      void request.body?.cancel().catch(() => undefined);
      return payloadTooLarge(maxBytes, instance);
    }

    let body: string | undefined;
    if (method === 'POST') {
      const read = await readBoundedBody(request, maxBytes);
      if (!read.ok) return payloadTooLarge(maxBytes, instance);
      body = read.body;
    }

    const upstream = await fetch(target, {
      method,
      headers,
      body,
      signal: request.signal,
      cache: 'no-store',
      redirect: 'error',
    });

    const contentType = upstream.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    const expectedType = upstream.ok ? (stream ? 'text/event-stream' : 'application/json') : 'application/problem+json';
    if (contentType !== expectedType || upstream.body === null) {
      void upstream.body?.cancel().catch(() => undefined);
      return problem(502, 'The research API returned an unexpected response.');
    }

    const responseHeaders = new Headers({
      'Content-Type': expectedType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (stream && upstream.ok) responseHeaders.set('X-Accel-Buffering', 'no');
    // The other headers of the answer of the API are for this server only.
    for (const name of PASSED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return problem(502, 'The connection to the research API failed.');
  }
}

async function handle(request: Request, { params }: Context): Promise<Response> {
  const host = request.headers.get('Host');
  if (!isAllowedHost(host)) return problem(403, hostProblem);

  const route = routeOf((await params).path);
  if (route === null) return problem(404, 'Research route not found.');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { Allow: allow(route.methods) } });
  if (!(route.methods as readonly string[]).includes(request.method)) {
    return problem(405, 'Method not allowed', `This route accepts ${allow(route.methods)}.`, { Allow: allow(route.methods) });
  }

  const origin = request.headers.get('Origin');
  if (request.method === 'POST' && origin !== null) {
    const scheme = (request.headers.get('X-Forwarded-Proto') ?? 'http').split(',')[0].trim();
    if ((scheme !== 'http' && scheme !== 'https') || origin !== `${scheme}://${host}`) {
      return problem(403, 'The request must come from the research site.');
    }
  }
  return proxy(request, route);
}

/** RFC 9110: the answer to HEAD has the status and the headers of the answer to GET, and has no body. */
export async function HEAD(request: Request, context: Context): Promise<Response> {
  const response = await handle(request, context);
  void response.body?.cancel().catch(() => undefined);
  return new Response(null, { status: response.status, headers: response.headers });
}

export const GET = handle;
export const POST = handle;
export const OPTIONS = handle;
export const PUT = handle;
export const DELETE = handle;
export const PATCH = handle;
