import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT } from './route';

const site = 'http://127.0.0.1:3000';
const originalUrl = process.env.DEEP_SPRINTER_API_URL;
const originalKey = process.env.DEEP_SPRINTER_API_KEY;
const originalHosts = process.env.DEEP_SPRINTER_WEB_HOSTS;
const originalMaxBody = process.env.API_MAX_REQUEST_BODY_BYTES;

afterEach(() => {
  mock.restore();
  if (originalUrl === undefined) delete process.env.DEEP_SPRINTER_API_URL;
  else process.env.DEEP_SPRINTER_API_URL = originalUrl;
  if (originalKey === undefined) delete process.env.DEEP_SPRINTER_API_KEY;
  else process.env.DEEP_SPRINTER_API_KEY = originalKey;
  if (originalHosts === undefined) delete process.env.DEEP_SPRINTER_WEB_HOSTS;
  else process.env.DEEP_SPRINTER_WEB_HOSTS = originalHosts;
  if (originalMaxBody === undefined) delete process.env.API_MAX_REQUEST_BODY_BYTES;
  else process.env.API_MAX_REQUEST_BODY_BYTES = originalMaxBody;
});

function serverRequest(path: string, init?: RequestInit, host: string | null = '127.0.0.1:3000'): Request {
  const { headers, ...options } = init ?? {};
  const request = new Request(`http://localhost:3000${path}`, options);
  // Happy DOM strips headers such as Host during Request construction.
  new Headers(headers).forEach((value, name) => request.headers.set(name, value));
  if (host !== null) request.headers.set('Host', host);
  return request;
}

function context(...path: string[]): { params: Promise<{ path: string[] }> } {
  return { params: Promise.resolve({ path }) };
}

function spyOnFetch() {
  return spyOn(globalThis as Pick<Window, 'fetch'>, 'fetch');
}

test('proxies run creation with the server key and preserves the idempotency header', async () => {
  const key = crypto.randomUUID();
  process.env.DEEP_SPRINTER_API_URL = 'https://api.example.test';
  process.env.DEEP_SPRINTER_API_KEY = key;
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({ id: 'run_001' }, { status: 202 }));
  const body = JSON.stringify({ topic: 'Bridge toll', harness: { type: 'massively_parallel' } });
  const incoming = serverRequest('/api/v1/research-runs', {
    method: 'POST',
    headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json', 'Idempotency-Key': 'same-run-001' },
    body,
  });
  incoming.headers.set('Origin', site);
  incoming.headers.set('Cookie', 'browser=1');
  const response = await POST(incoming, context('research-runs'));

  expect(response.status).toBe(202);
  const [target, request] = fetch.mock.calls[0];
  const headers = new Headers(request?.headers);
  expect(String(target)).toBe('https://api.example.test/v1/research-runs');
  expect(headers.get('Authorization') === `Bearer ${key}`).toBe(true);
  expect(headers.get('Idempotency-Key')).toBe('same-run-001');
  expect(headers.has('Cookie')).toBe(false);
  expect(request?.body).toBe(body);
  expect(request?.redirect).toBe('error');
  expect(response.headers.has('Authorization')).toBe(false);
});

test('forwards both event cursors and streams the upstream body without waiting for it to close', async () => {
  delete process.env.DEEP_SPRINTER_API_URL;
  delete process.env.DEEP_SPRINTER_API_KEY;
  let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({ start: (controller) => { upstream = controller; } });
  const fetch = spyOnFetch().mockImplementation(async () => new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Set-Cookie': 'server=1' },
  }));
  const request = serverRequest('/api/v1/research-runs/run_001/stream?after=&other=1', { headers: { 'Last-Event-ID': '12' } });
  const response = await GET(request, context('research-runs', 'run_001', 'stream'));
  const [target, init] = fetch.mock.calls[0];

  expect(String(target)).toBe('http://127.0.0.1:3001/v1/research-runs/run_001/stream?after=');
  expect(new Headers(init?.headers).get('Last-Event-ID')).toBe('12');
  expect(new Headers(init?.headers).has('Authorization')).toBe(false);
  expect(init?.signal).toBe(request.signal);
  expect(response.headers.get('X-Accel-Buffering')).toBe('no');
  expect(response.headers.has('Set-Cookie')).toBe(false);
  const reader = response.body!.getReader();
  upstream!.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(': heartbeat\n\n');
  upstream!.close();
});

test('proxies only GET sources and POST cancel for a run', async () => {
  process.env.DEEP_SPRINTER_API_URL = 'https://api.example.test';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({ data: [] }));
  const source = context('research-runs', 'run_001', 'sources');
  const cancel = context('research-runs', 'run_001', 'actions', 'cancel');
  const sourcesPath = '/api/v1/research-runs/run_001/sources';
  const cancelPath = '/api/v1/research-runs/run_001/actions/cancel';

  expect((await POST(serverRequest(sourcesPath, { method: 'POST' }), source)).status).toBe(405);
  expect((await GET(serverRequest(cancelPath), cancel)).status).toBe(405);
  expect((await POST(serverRequest(cancelPath, { method: 'POST' }), context('research-runs', 'run_001', 'actions', 'finalize'))).status).toBe(404);
  expect((await POST(serverRequest(cancelPath, { method: 'POST' }), context('research-runs', '..', 'actions', 'cancel'))).status).toBe(404);
  const incoming = serverRequest(cancelPath, { method: 'POST' });
  incoming.headers.set('Origin', 'https://other.example.test');
  expect((await POST(incoming, cancel)).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();

  expect((await GET(serverRequest(`${sourcesPath}?ignored=1`), source)).status).toBe(200);
  incoming.headers.set('Origin', site);
  expect((await POST(incoming, cancel)).status).toBe(200);
  expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
    ['https://api.example.test/v1/research-runs/run_001/sources', 'GET'],
    ['https://api.example.test/v1/research-runs/run_001/actions/cancel', 'POST'],
  ]);
});

test('restricts proxied routes and cross-origin submissions and refuses upstream HTML', async () => {
  const fetch = spyOnFetch().mockImplementation(async () => new Response('<script>ignored</script>', {
    headers: { 'Content-Type': 'text/html' },
  }));
  expect((await GET(serverRequest('/api/v1/healthz'), context('healthz'))).status).toBe(404);
  expect((await GET(serverRequest('/api/v1/research-runs'), context('research-runs'))).status).toBe(405);
  const incoming = serverRequest('/api/v1/research-runs', { method: 'POST', headers: { Origin: 'http://evil.example:3000' } });
  expect((await POST(incoming, context('research-runs'))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  const response = await GET(serverRequest('/api/v1/capabilities'), context('capabilities'));
  expect(response.status).toBe(502);
  expect(response.headers.get('Content-Type')).toBe('application/problem+json');
});

test.each(['localhost:3000', '127.42.255.8:3000', '[::1]:3000'])('proxies a same-origin POST from %s', async (host: string) => {
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}, { status: 202 }));
  const request = serverRequest('/api/v1/research-runs', { method: 'POST', headers: { Origin: `http://${host}` } }, host);

  expect((await POST(request, context('research-runs'))).status).toBe(202);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('proxies an HTTPS POST only when the exact host is configured', async () => {
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}, { status: 202 }));
  const request = (scheme: string = 'https'): Request => serverRequest('/api/v1/research-runs', {
    method: 'POST',
    headers: { Origin: 'https://research.example.org', 'X-Forwarded-Proto': scheme },
  }, 'research.example.org');

  delete process.env.DEEP_SPRINTER_WEB_HOSTS;
  const response = await POST(request(), context('research-runs'));
  expect(response.status).toBe(403);
  expect((await response.json()).detail).toContain('DEEP_SPRINTER_WEB_HOSTS');
  process.env.DEEP_SPRINTER_WEB_HOSTS = '*.example.org, other.research.example.org';
  expect((await POST(request(), context('research-runs'))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();

  process.env.DEEP_SPRINTER_WEB_HOSTS = 'extra.example.org, RESEARCH.example.org ';
  expect((await POST(request(), context('research-runs'))).status).toBe(202);
  expect((await POST(request('https, http'), context('research-runs'))).status).toBe(202);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('refuses GET from an unlisted host even when the forwarded host is allowed', async () => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = '';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));
  const request = serverRequest('/api/v1/capabilities', { headers: { 'X-Forwarded-Host': 'localhost:3000' } }, 'evil.example:3000');

  const response = await GET(request, context('capabilities'));
  expect(response.status).toBe(403);
  expect((await response.json()).detail).toContain('DEEP_SPRINTER_WEB_HOSTS');
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['http, https', 'ftp', ''])('refuses a POST with forwarded scheme "%s" and an HTTPS origin', async (scheme: string) => {
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));
  const request = serverRequest('/api/v1/research-runs', {
    method: 'POST',
    headers: { Origin: 'https://127.0.0.1:3000', 'X-Forwarded-Proto': scheme },
  });

  expect((await POST(request, context('research-runs'))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

test('proxies a POST without Origin from an allowed host', async () => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = '';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}, { status: 202 }));
  const request = serverRequest('/api/v1/research-runs', { method: 'POST' }, 'localhost');

  expect((await POST(request, context('research-runs'))).status).toBe(202);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each([null, '', ':3000', 'bad_host', '[localhost]', 'localhost:abc', 'localhost:65536'])('refuses an invalid Host of "%s"', async (host: string | null) => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = 'bad_host, [localhost]';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  const response = await GET(serverRequest('/api/v1/capabilities', undefined, host), context('capabilities'));
  expect(response.status).toBe(403);
  expect((await response.json()).detail).toContain('DEEP_SPRINTER_WEB_HOSTS');
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ['OPTIONS', OPTIONS, 204],
  ['PUT', PUT, 405],
  ['DELETE', DELETE, 405],
  ['PATCH', PATCH, 405],
] as const)('checks Host for %s and preserves the allowed-host response', async (method, handler, status) => {
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));
  const response = await handler(serverRequest('/api/v1/capabilities', { method }), context('capabilities'));
  expect(response.status).toBe(status);
  // The header `Allow` names the methods of the path, also in the answer to OPTIONS.
  expect(response.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');

  const denied = await handler(serverRequest('/api/v1/capabilities', { method }, 'evil.example:3000'), context('capabilities'));
  expect(denied.status).toBe(403);
  expect((await denied.json()).detail).toContain('DEEP_SPRINTER_WEB_HOSTS');
  expect(fetch).not.toHaveBeenCalled();
});

test('proxies the report of a run and refuses a path that is not a route of the API', async () => {
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));
  const report = await GET(serverRequest('/api/v1/research-runs/run_001/report'), context('research-runs', 'run_001', 'report'));
  expect(report.status).toBe(200);
  expect(String(fetch.mock.calls[0][0])).toBe('http://127.0.0.1:3001/v1/research-runs/run_001/report');

  for (const path of [
    ['research-runs', 'run_001', 'tokens'],
    ['research-runs', 'run_001', 'stream', 'after'],
    ['research-runs', '', 'stream'],
    ['research-runs', '.', 'stream'],
    ['research-runs', '..', 'stream'],
    ['research-runs', '../capabilities'],
    ['research-runs', 'run\\001'],
    ['research-runs', 'run/001'],
  ]) {
    const response = await GET(serverRequest('/api/v1/research-runs/run_001/report'), context(...path));
    expect(response.status).toBe(404);
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

const readable = [
  ['capabilities', ['capabilities'], '/api/v1/capabilities', 'application/json'],
  ['a run', ['research-runs', 'run_001'], '/api/v1/research-runs/run_001', 'application/json'],
  ['the stream', ['research-runs', 'run_001', 'stream'], '/api/v1/research-runs/run_001/stream', 'text/event-stream'],
] as const;
const refused = (): Response => { throw new Error('The route must not call the API for this request'); };

test.each(readable)('answers HEAD to %s with the status and the headers of the API and no body', async (_, segments, path, contentType) => {
  let stopped = 0;
  let missing = false;
  const fetch = spyOnFetch().mockImplementation(async () => missing
    ? new Response(JSON.stringify({ title: 'Not Found', status: 404, detail: 'This run does not exist.' }), {
      status: 404, headers: { 'Content-Type': 'application/problem+json' },
    })
    : new Response(new ReadableStream<Uint8Array>({ cancel: () => { stopped += 1; } }), {
      headers: { 'Content-Type': contentType, 'Cache-Control': 'max-age=60' },
    }));

  const head = await HEAD(serverRequest(path, { method: 'HEAD' }), context(...segments));
  expect(fetch.mock.calls[0][1]?.method).toBe('GET');
  expect(head.status).toBe(200);
  expect(await head.text()).toBe('');
  expect(head.headers.get('Content-Type')).toBe(contentType);
  expect(head.headers.get('Cache-Control')).toBe('no-store');
  // The route closes the body of the API at once. A stream stays open until the run ends.
  expect(stopped).toBe(1);
  const get = await GET(serverRequest(path), context(...segments));
  expect(get.status).toBe(head.status);
  expect([...get.headers]).toEqual([...head.headers]);
  await get.body?.cancel();

  missing = true;
  const absent = await HEAD(serverRequest(path, { method: 'HEAD' }), context(...segments));
  expect(absent.status).toBe(404);
  expect(absent.headers.get('Content-Type')).toBe('application/problem+json');
  expect(await absent.text()).toBe('');
  expect(fetch).toHaveBeenCalledTimes(3);
});

test.each(readable)('answers 405 with Allow and a problem document to a method that %s does not accept', async (_, segments, path) => {
  const fetch = spyOnFetch().mockImplementation(async () => refused());
  for (const [handler, method] of [[POST, 'POST'], [PUT, 'PUT'], [DELETE, 'DELETE'], [PATCH, 'PATCH']] as const) {
    const response = await handler(serverRequest(path, { method }), context(...segments));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
    expect(response.headers.get('Content-Type')).toBe('application/problem+json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      type: 'about:blank', title: 'Method not allowed', status: 405, detail: 'This route accepts GET, HEAD, OPTIONS.',
    });
  }
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ['the collection of runs', ['research-runs'], '/api/v1/research-runs'],
  ['the cancel action', ['research-runs', 'run_001', 'actions', 'cancel'], '/api/v1/research-runs/run_001/actions/cancel'],
] as const)('answers 405 with Allow to a read of %s', async (_, segments, path) => {
  const fetch = spyOnFetch().mockImplementation(async () => refused());
  for (const [handler, method] of [[GET, 'GET'], [HEAD, 'HEAD'], [PUT, 'PUT'], [DELETE, 'DELETE'], [PATCH, 'PATCH']] as const) {
    const response = await handler(serverRequest(path, { method }), context(...segments));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST, OPTIONS');
    if (method === 'HEAD') {
      // The answer to HEAD has no body also when the route refuses the method.
      expect(response.body).toBeNull();
    } else {
      expect((await response.json()).detail).toBe('This route accepts POST, OPTIONS.');
    }
  }
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ...readable.map(([name, segments]) => [name, segments, 'GET, HEAD, OPTIONS'] as const),
  ['the collection of runs', ['research-runs'], 'POST, OPTIONS'],
  ['the cancel action', ['research-runs', 'run_001', 'actions', 'cancel'], 'POST, OPTIONS'],
] as const)('answers OPTIONS to %s with only the methods of that path', async (_, segments, allowed) => {
  const fetch = spyOnFetch().mockImplementation(async () => refused());
  const response = await OPTIONS(serverRequest('/api/v1/any', { method: 'OPTIONS' }), context(...segments));
  expect(response.status).toBe(204);
  expect(response.headers.get('Allow')).toBe(allowed);
  expect(await response.text()).toBe('');
  expect(fetch).not.toHaveBeenCalled();
});

test('answers 404 to OPTIONS for a path that is not a route of the API', async () => {
  const fetch = spyOnFetch().mockImplementation(async () => refused());
  for (const segments of [['healthz'], ['research-runs', 'run_001', 'tokens'], ['research-runs', 'run_001', 'actions', 'finalize']]) {
    const response = await OPTIONS(serverRequest('/api/v1/any', { method: 'OPTIONS' }), context(...segments));
    expect(response.status).toBe(404);
    expect(response.headers.has('Allow')).toBe(false);
    expect(response.headers.get('Content-Type')).toBe('application/problem+json');
  }
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['a..b:3000', '-start.example', 'end-.example', '[abcd]'])('refuses the Host %s that is configured but not valid', async (host: string) => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = 'a..b, -start.example, end-.example, [abcd]';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  expect((await GET(serverRequest('/api/v1/capabilities', undefined, host), context('capabilities'))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['127.0.0.1.evil.example:3000', '127.abc', '192.168.1.5:3000', '1270.0.0.1'])('refuses the Host %s that is not the loopback interface', async (host: string) => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = '';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  expect((await GET(serverRequest('/api/v1/capabilities', undefined, host), context('capabilities'))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['localhost:65535', '127.0.0.1', '[::1]', 'research.example.org:443'])('accepts the valid Host %s', async (host: string) => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = 'research.example.org';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  expect((await GET(serverRequest('/api/v1/capabilities', undefined, host), context('capabilities'))).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(['localhost.:3000', '127.0.0.1.:3000', 'research.example.org.:3000', 'RESEARCH.example.org.:443'])('accepts the Host %s with a final dot', async (host: string) => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = 'research.example.org';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  expect((await GET(serverRequest('/api/v1/capabilities', undefined, host), context('capabilities'))).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(['example.org.:3000', 'localhost.evil.example.:3000', '127.0.0.1.evil.example.:3000'])('refuses the Host %s with a final dot', async (host: string) => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = 'research.example.org';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  expect((await GET(serverRequest('/api/v1/capabilities', undefined, host), context('capabilities'))).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

test('accepts a configured name with a final dot for a Host with the dot and for a Host without it', async () => {
  process.env.DEEP_SPRINTER_WEB_HOSTS = 'research.example.org.';
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  for (const host of ['research.example.org.:3000', 'research.example.org:3000']) {
    expect((await GET(serverRequest('/api/v1/capabilities', undefined, host), context('capabilities'))).status).toBe(200);
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('accepts a configured name of 253 characters, the longest name of DNS, and refuses a longer one', async () => {
  const labels = Array<string>(62).fill('aaa');
  const longest = [...labels, 'aaaaa'].join('.');
  const longer = [...labels, 'aaaaaa'].join('.');
  expect(longest).toHaveLength(253);
  expect(longer).toHaveLength(254);
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  process.env.DEEP_SPRINTER_WEB_HOSTS = longest;
  expect((await GET(serverRequest('/api/v1/capabilities', undefined, longest), context('capabilities'))).status).toBe(200);
  process.env.DEEP_SPRINTER_WEB_HOSTS = longer;
  expect((await GET(serverRequest('/api/v1/capabilities', undefined, longer), context('capabilities'))).status).toBe(403);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each([
  'ftp://api.example.test',
  'https://user:word@api.example.test',
  'https://:word@api.example.test',
  'https://api.example.test/v1?limit=1',
  'https://api.example.test/#top',
])('answers 502 and calls no upstream for the research API address %s', async (address: string) => {
  process.env.DEEP_SPRINTER_API_URL = address;
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({}));

  const response = await GET(serverRequest('/api/v1/capabilities'), context('capabilities'));
  expect(response.status).toBe(502);
  expect((await response.json()).detail).toBe('The research API address is invalid.');
  expect(fetch).not.toHaveBeenCalled();
});

test('answers 502 when the connection to the research API fails', async () => {
  spyOnFetch().mockImplementation(async () => { throw new TypeError('fetch failed'); });

  const response = await GET(serverRequest('/api/v1/capabilities'), context('capabilities'));
  expect(response.status).toBe(502);
  expect((await response.json()).detail).toBe('The connection to the research API failed.');
});

test('sets the header that disables buffering on a successful stream only', async () => {
  let refused = false;
  spyOnFetch().mockImplementation(async () => refused
    ? new Response(JSON.stringify({ title: 'Gone', status: 410, detail: 'This run has ended.' }), {
      status: 410, headers: { 'Content-Type': 'application/problem+json' },
    })
    : Response.json({}));

  const json = await GET(serverRequest('/api/v1/capabilities'), context('capabilities'));
  expect(json.status).toBe(200);
  expect(json.headers.has('X-Accel-Buffering')).toBe(false);
  refused = true;
  const problem = await GET(serverRequest('/api/v1/research-runs/run_001/stream'), context('research-runs', 'run_001', 'stream'));
  expect(problem.status).toBe(410);
  expect(problem.headers.get('Content-Type')).toBe('application/problem+json');
  expect(problem.headers.has('X-Accel-Buffering')).toBe(false);
});

test('passes Retry-After and Location from the answer of the API to the client, and no other header', async () => {
  spyOnFetch().mockImplementation(async () => Response.json({ id: 'run_001' }, {
    status: 202,
    headers: { Location: '/v1/research-runs/run_001', 'Retry-After': '30', 'Set-Cookie': 'server=1', 'X-Upstream-Only': '1', 'Cache-Control': 'max-age=60' },
  }));

  const created = await POST(serverRequest('/api/v1/research-runs', { method: 'POST', headers: { Origin: site } }), context('research-runs'));
  expect(created.status).toBe(202);
  expect(created.headers.get('Location')).toBe('/v1/research-runs/run_001');
  expect(created.headers.get('Retry-After')).toBe('30');
  // The client gets the two headers above and the three headers of this route.
  expect([...created.headers.keys()].map((name) => name.toLowerCase()).sort()).toEqual(['cache-control', 'content-type', 'location', 'retry-after', 'x-content-type-options']);
  expect(created.headers.get('Cache-Control')).toBe('no-store');
});

test('passes Retry-After of a problem of the API, and passes no header when the answer has none', async () => {
  let limited = false;
  spyOnFetch().mockImplementation(async () => limited
    ? Response.json({ title: 'Too Many Requests', status: 429 }, { status: 429, headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '60' } })
    : Response.json({}));

  const allowed = await GET(serverRequest('/api/v1/capabilities'), context('capabilities'));
  expect(allowed.headers.has('Retry-After')).toBe(false);
  expect(allowed.headers.has('Location')).toBe(false);
  limited = true;
  const problem = await GET(serverRequest('/api/v1/capabilities'), context('capabilities'));
  expect(problem.status).toBe(429);
  expect(problem.headers.get('Retry-After')).toBe('60');
  expect(problem.headers.has('Location')).toBe(false);
});

test('refuses a POST with Content-Length above API_MAX_REQUEST_BODY_BYTES before reading the body or calling upstream', async () => {
  process.env.API_MAX_REQUEST_BODY_BYTES = '256';
  const fetch = spyOnFetch().mockImplementation(async () => refused());
  let pulled = 0;
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        pulled += 1;
      },
      cancel() {
        cancelled += 1;
      },
    },
    { highWaterMark: 0 },
  );
  const request = serverRequest('/api/v1/research-runs', {
    method: 'POST',
    headers: {
      Origin: site,
      'Content-Type': 'application/json',
      'Content-Length': '146800652',
      'Idempotency-Key': 'oversize-declared-1',
    },
    body: stream,
  });

  const response = await POST(request, context('research-runs'));
  expect(response.status).toBe(413);
  expect(response.headers.get('Content-Type')).toBe('application/problem+json');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Connection')).toBe('close');
  expect(await response.json()).toEqual({
    type: 'https://durable-researcher.local/problems/payload_too_large',
    title: 'Payload Too Large',
    status: 413,
    detail: 'The body of the request is above the limit of 256 bytes. Send a smaller request.',
    instance: '/api/v1/research-runs',
  });
  expect(pulled).toBe(0);
  expect(cancelled).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
});

test('stops reading a streamed POST body of unknown size once it exceeds API_MAX_REQUEST_BODY_BYTES', async () => {
  process.env.API_MAX_REQUEST_BODY_BYTES = '1024';
  const fetch = spyOnFetch().mockImplementation(async () => refused());
  let chunksPulled = 0;
  let cancelled = 0;
  const chunk = new Uint8Array(400).fill(97);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      // Without a bounded reader this would produce 40 MB (100,000 chunks).
      if (chunksPulled > 100_000) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      cancelled += 1;
    },
  });
  const request = serverRequest('/api/v1/research-runs', {
    method: 'POST',
    headers: { Origin: site, 'Content-Type': 'application/json', 'Idempotency-Key': 'oversize-stream-1' },
    body: stream,
  });

  const response = await POST(request, context('research-runs'));
  expect(response.status).toBe(413);
  expect(response.headers.get('Content-Type')).toBe('application/problem+json');
  expect(await response.json()).toEqual({
    type: 'https://durable-researcher.local/problems/payload_too_large',
    title: 'Payload Too Large',
    status: 413,
    detail: 'The body of the request is above the limit of 1024 bytes. Send a smaller request.',
    instance: '/api/v1/research-runs',
  });
  // Stops on the 3rd chunk (1,200 > 1,024 bytes) instead of reading the stream to completion.
  expect(chunksPulled).toBeLessThanOrEqual(4);
  expect(cancelled).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
});

test('accepts a POST body at the exact API_MAX_REQUEST_BODY_BYTES limit and rejects invalid config', async () => {
  const payload = JSON.stringify({ topic: 'Bridge toll', harness: { type: 'massively_parallel' } });
  const byteLength = new TextEncoder().encode(payload).byteLength;
  process.env.API_MAX_REQUEST_BODY_BYTES = String(byteLength);
  const fetch = spyOnFetch().mockImplementation(async () => Response.json({ id: 'run_exact' }, { status: 202 }));

  const ok = await POST(
    serverRequest('/api/v1/research-runs', {
      method: 'POST',
      headers: { Origin: site, 'Content-Type': 'application/json', 'Idempotency-Key': 'exact-limit-01' },
      body: payload,
    }),
    context('research-runs'),
  );
  expect(ok.status).toBe(202);
  expect(fetch.mock.calls[0]?.[1]?.body).toBe(payload);

  process.env.API_MAX_REQUEST_BODY_BYTES = '0';
  const badConfig = await POST(
    serverRequest('/api/v1/research-runs', {
      method: 'POST',
      headers: { Origin: site, 'Content-Type': 'application/json', 'Idempotency-Key': 'bad-config-01' },
      body: payload,
    }),
    context('research-runs'),
  );
  expect(badConfig.status).toBe(500);
  expect(badConfig.headers.get('Content-Type')).toBe('application/problem+json');
  expect(fetch).toHaveBeenCalledTimes(1);
});

