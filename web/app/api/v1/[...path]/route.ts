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

function isAllowedHost(host: string | null): host is string {
  if (host === null) return false;
  const authority = /^(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(host);
  if (!authority || Number(authority[2] ?? 0) > 65535) return false;

  const name = authority[1].toLowerCase();
  if (name.startsWith('[')) {
    if (isIP(name.slice(1, -1)) !== 6) return false;
  } else {
    const dnsName = name.replace(/\.$/, '');
    if (dnsName.length > 253 || dnsName.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      return false;
    }
  }
  if (name === 'localhost' || name === '[::1]' || (name.startsWith('127.') && isIP(name) === 4)) return true;
  return (process.env.DEEP_SPRINTER_WEB_HOSTS ?? '').split(',').some((entry) => entry.trim().toLowerCase() === name);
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

    const upstream = await fetch(target, {
      method,
      headers,
      body: method === 'POST' ? await request.text() : undefined,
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
