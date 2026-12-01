import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { createApiHandler } from '../../src/api/index';
import { createResearchService, InMemoryRunStore } from '../../src/service/index';
import { generateResearchContract } from './generate-research-contract';
import { createResearchClient, newIdempotencyKey, ResearchApiError, ResearchConnectionError } from './research-client';
import { at, origin, runId, runPath, runsPath } from './research-test-fixtures';

afterEach(() => mock.restore());

test('generates distinct version 4 UUIDs for idempotency', () => {
  // A page of plain HTTP on a name that is not on the loopback interface has no `crypto.randomUUID`.
  const uuid = spyOn(crypto, 'randomUUID').mockImplementation(() => { throw new Error('Not a secure context'); });
  const first = newIdempotencyKey();
  const second = newIdempotencyKey();
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  expect(first).toMatch(uuidV4);
  expect(second).toMatch(uuidV4);
  expect(second).not.toBe(first);
  expect(uuid).not.toHaveBeenCalled();
});

test('generates the checked-in client types from /v1/openapi.json', async () => {
  const api = createApiHandler({ apiKey: null, environment: 'test' });
  const response = await api(new Request(`${origin}/v1/openapi.json`));
  expect(response.status).toBe(200);
  expect(generateResearchContract(await response.json())).toBe(await Bun.file(`${import.meta.dir}/research-contract.ts`).text());
});

function fixtureApi(apiKey: string) {
  const service = createResearchService({
    store: InMemoryRunStore.open({ now: () => at }),
    configuration: {
      writerModes: ['default'],
      research: { provider: 'fixture', model: 'research' },
      frontier: null,
      calibration: { providerId: 'fixture', modelId: 'judge', version: '1', thresholds: { duplicate: 0.8 } },
    },
    identity: { newRunId: () => runId, now: () => at },
  });
  return { service, handle: createApiHandler({ service, apiKey, environment: 'test' }) };
}

test('sends bearer auth in headers and follows the API cursor precedence', async () => {
  const apiKey = crypto.randomUUID();
  const { service, handle } = fixtureApi(apiKey);
  const requests: Request[] = [];
  const client = createResearchClient({
    apiKey,
    baseUrl: origin,
    fetch: (url, init) => {
      const request = new Request(url, init);
      requests.push(request.clone());
      return handle(request);
    },
  });
  const created = await client.createRun({ topic: 'A topic', harness: { type: 'massively_parallel' } }, 'test-request-01');
  expect(created).toMatchObject({ id: runId, status: 'queued', eventWatermark: 0 });
  await service.advanceRun(runId, { to: 'researching' });
  await service.publishEvents(runId, [{ type: 'run.phase', phase: 'investigating' }]);
  await client.cancelRun(runId);
  expect((await client.getRun(runId)).eventWatermark).toBe(3);

  const cases = [
    [{ afterSeq: 1 }, [2, 3]],
    [{ lastEventId: 1 }, [2, 3]],
    [{ afterSeq: 1, lastEventId: 2 }, [2, 3]],
    [{ afterSeq: '', lastEventId: 2 }, [1, 2, 3]],
  ] as const;
  for (const [cursor, ids] of cases) {
    const response = await client.openRunStream(runId, cursor);
    const body = await response.text();
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(body.startsWith(': heartbeat\n\n')).toBe(true);
    expect([...body.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))).toEqual([...ids]);
    expect(body.includes('\nevent:')).toBe(false);
  }

  const keyStayedInHeader = requests.every((request) => {
    const url = new URL(request.url);
    return !request.url.includes(apiKey) && ![...url.searchParams.keys()].some((key) => ['api_key', 'key', 'access_token'].includes(key)) &&
      !request.headers.has('Cookie') && request.headers.get('Authorization') === `Bearer ${apiKey}`;
  });
  expect(keyStayedInHeader).toBe(true);
  for (const name of ['api_key', 'key', 'access_token']) {
    const response = await handle(new Request(`${origin}${runsPath}/${runId}/stream?${name}=${apiKey}`));
    expect(response.status).toBe(401);
  }
  const cookieOnly = await handle(new Request(`${origin}${runsPath}/${runId}/stream`, { headers: { Cookie: `api_key=${apiKey}` } }));
  expect(cookieOnly.status).toBe(401);
});

test('builds each request from the base URL without a cache, and stops at a body that is not JSON', async () => {
  const calls: { url: string; method: string; accept: string | null; cache: string | undefined }[] = [];
  let body = '{}';
  const client = createResearchClient({
    baseUrl: `${origin}/`,
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init.method ?? 'GET', accept: new Headers(init.headers).get('Accept'), cache: init.cache });
      return new Response(body, { headers: { 'Content-Type': 'application/json' } });
    },
  });
  await client.getCapabilities();
  await client.createRun({ topic: 'A topic', harness: { type: 'massively_parallel' } }, 'test-request-02');
  await client.listRuns({ cursor: 'page_2', limit: 5 });
  await client.listRuns();
  await client.getRun('run one/two');
  await client.deleteRun(runId);
  await client.listSources(runId);
  await client.listEvents(runId, { afterSeq: 3, limit: 7 });
  await client.listEvents(runId);
  await client.openRunStream(runId, { afterSeq: '', lastEventId: 4 });
  await client.openRunStream(runId);
  await client.getReport(runId);
  await client.finalizeRun(runId);
  await client.cancelRun(runId);
  const request = (path: string, method = 'GET', accept: string | null = null) => ({ url: `${origin}${path}`, method, accept, cache: 'no-store' });
  // An empty `after` is a cursor that starts at the first event.
  expect(calls).toEqual([
    request('/v1/capabilities'),
    request(runsPath, 'POST'),
    request(`${runsPath}?cursor=page_2&limit=5`),
    request(runsPath),
    request(`${runsPath}/run%20one%2Ftwo`),
    request(runPath, 'DELETE'),
    request(`${runPath}/sources`),
    request(`${runPath}/events?after=3&limit=7`),
    request(`${runPath}/events`),
    // A stream says what type of answer it needs. A cache or a proxy reads that and does not hold the frames.
    request(`${runPath}/stream?after=`, 'GET', 'text/event-stream'),
    request(`${runPath}/stream`, 'GET', 'text/event-stream'),
    request(`${runPath}/report`),
    request(`${runPath}/actions/finalize`, 'POST'),
    request(`${runPath}/actions/cancel`, 'POST'),
  ]);

  // A body that is not JSON is a defect of the contract and not a failure that a new read can repair.
  for (const text of ['not json', '']) {
    body = text;
    await expect(client.getCapabilities()).rejects.toBeInstanceOf(SyntaxError);
  }
  for (const baseUrl of [`${origin}?key=1`, `${origin}#part`]) {
    expect(() => createResearchClient({ baseUrl })).toThrow('The research API base URL cannot have a query or fragment');
  }
});

test('reports a failed connection and gives the reason of an abort', async () => {
  const cause = new TypeError('Network interrupted');
  const offline = createResearchClient({ baseUrl: origin, fetch: async () => { throw cause; } });
  await expect(offline.getRun(runId)).rejects.toMatchObject({ name: 'ResearchConnectionError', cause });
  // The message of an error of the API is the detail of its problem. A problem without a detail gives the status.
  expect(new ResearchApiError(404, { type: 'https://durable-researcher.local/problems/not_found', title: 'Not Found', status: 404, detail: 'Unknown run' }).message).toBe('Unknown run');
  expect(new ResearchApiError(503).message).toBe('Research API returned HTTP 503');
  const brokenBody = createResearchClient({
    baseUrl: origin,
    fetch: async () => new Response(new ReadableStream<Uint8Array>({ pull(stream) { stream.error(cause); } }), { headers: { 'Content-Type': 'application/json' } }),
  });
  await expect(brokenBody.getRun(runId)).rejects.toBeInstanceOf(ResearchConnectionError);

  // An abort is not a failure of the connection. The reason of the abort is the error of the request.
  const reason = new DOMException('The view closed', 'AbortError');
  const abortedDuring = (fail: () => Response): Promise<unknown> => {
    const controller = new AbortController();
    const client = createResearchClient({ baseUrl: origin, fetch: async () => { controller.abort(reason); return fail(); } });
    return client.getRun(runId, controller.signal).catch((error: unknown) => error);
  };
  expect(await abortedDuring(() => { throw new TypeError('The request was aborted'); })).toBe(reason);
  expect(await abortedDuring(() => new Response(new ReadableStream<Uint8Array>({ pull(stream) { stream.error(cause); } })))).toBe(reason);
});

test('reaches each operation of the API', async () => {
  const apiKey = crypto.randomUUID();
  const { service, handle } = fixtureApi(apiKey);
  const client = createResearchClient({ apiKey, baseUrl: `${origin}/`, fetch: (url, init) => handle(new Request(url, init)) });
  expect(await client.getCapabilities()).toMatchObject({ writerModes: ['default'], sotaAvailable: false });
  await client.createRun({ topic: 'A topic', harness: { type: 'massively_parallel' } }, 'test-request-03');
  expect((await client.listRuns()).data.map(({ id }) => id)).toEqual([runId]);
  await service.advanceRun(runId, { to: 'researching' });
  expect(await client.listSources(runId)).toEqual({ data: [] });
  // Finalize stops the research. The run writes its report after that, so it has no report at once.
  expect(await client.finalizeRun(runId)).toMatchObject({ id: runId, status: 'finalizing', report: null });
  expect((await client.getRun(runId)).stopReason).toBe('user_finalize');
  expect(await client.deleteRun(runId)).toBeUndefined();
  await expect(client.getRun(runId)).rejects.toMatchObject({ status: 404 });
  await expect(client.deleteRun(runId)).rejects.toMatchObject({ status: 404 });
});
