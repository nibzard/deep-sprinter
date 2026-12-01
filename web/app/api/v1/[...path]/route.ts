import { isIP } from 'node:net';

type Context = { params: Promise<{ path: string[] }> };

const hostProblem = 'The request host must be valid and allowed by DEEP_SPRINTER_WEB_HOSTS.';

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

function endpoint(method: string, segments: string[]): string | null {
  const [resource, id, child] = segments;
  if (method === 'POST') return segments.length === 1 && resource === 'research-runs' ? '/v1/research-runs' : null;
  if (segments.length === 1 && resource === 'capabilities') return '/v1/capabilities';
  if (resource !== 'research-runs' || !id || id === '.' || id === '..' || /[/\\]/.test(id)) return null;
  const run = `/v1/research-runs/${encodeURIComponent(id)}`;
  if (segments.length === 2) return run;
  if (segments.length === 3 && (child === 'stream' || child === 'events' || child === 'report')) return `${run}/${child}`;
  return null;
}

function problem(status: number, detail: string): Response {
  return Response.json({ type: 'about:blank', title: detail, status, detail }, {
    status,
    headers: { 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store' },
  });
}

async function proxy(request: Request, { params }: Context): Promise<Response> {
  const host = request.headers.get('Host');
  if (!isAllowedHost(host)) return problem(403, hostProblem);

  const origin = request.headers.get('Origin');
  if (request.method === 'POST' && origin !== null) {
    const scheme = (request.headers.get('X-Forwarded-Proto') ?? 'http').split(',')[0].trim();
    if ((scheme !== 'http' && scheme !== 'https') || origin !== `${scheme}://${host}`) {
      return problem(403, 'The request must come from the research site.');
    }
  }

  const path = endpoint(request.method, (await params).path);
  if (path === null) return problem(404, 'Research route not found.');
  const url = new URL(request.url);
  const stream = path.endsWith('/stream');
  const events = path.endsWith('/events');
  try {
    const target = new URL(process.env.DEEP_SPRINTER_API_URL?.trim() || 'http://127.0.0.1:3001');
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash) {
      return problem(502, 'The research API address is invalid.');
    }
    target.pathname = target.pathname.replace(/\/+$/, '') + path;
    for (const name of events ? ['after', 'limit'] : stream ? ['after'] : []) {
      const value = url.searchParams.get(name);
      if (value !== null) target.searchParams.set(name, value);
    }

    const headers = new Headers({ Accept: stream ? 'text/event-stream' : 'application/json, application/problem+json' });
    const key = process.env.DEEP_SPRINTER_API_KEY?.trim();
    if (key) headers.set('Authorization', `Bearer ${key}`);
    for (const name of request.method === 'POST' ? ['Content-Type', 'Idempotency-Key'] : stream ? ['Last-Event-ID'] : []) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }

    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? await request.text() : undefined,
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

function unproxied(request: Request): Response {
  if (!isAllowedHost(request.headers.get('Host'))) return problem(403, hostProblem);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { Allow: 'GET, HEAD, OPTIONS, POST' } });
  }
  return new Response(null, { status: 405 });
}

export const GET = proxy;
export const POST = proxy;
export const OPTIONS = unproxied;
export const PUT = unproxied;
export const DELETE = unproxied;
export const PATCH = unproxied;
