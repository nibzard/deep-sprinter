import type { RunCapabilities } from '../research/runs/index';
import type { ResearchService, RunCursor, RunEvent } from '../service/index';
import { RunCapabilitiesSchema } from '../service/validation/schemas';
import openapiDocument from './openapi.json';
import { ProblemError } from './problems';
import {
  ResearchEventsSchema,
  ResearchRunListSchema,
  ResearchRunReportSchema,
  ResearchRunSchema,
  SourceListSchema,
  decodeCursor,
  encodeCursor,
  jsonBody,
  publicEvent,
  publicReport,
  publicRunOf,
  publicSource,
} from './responses';
import type { RouteHandlers } from './router';
import { parseEventCursor, parseLimit, readCreateRunInput } from './schemas';
import { STREAM_HEADERS, eventStream, type StreamTiming } from './stream';

/** The minimum time in seconds before the client polls the run again: `Retry-After` of the create response. */
const RETRY_AFTER_SECONDS = '5';

/** The answer of each operation of a run when the API has no research service. The checks of the request come first. */
const noService = (): ProblemError => new ProblemError('internal_error', 'This API has no research service.');

/** Runs the work with the research service. Without a service, the operation answers `500 internal_error`. */
function withService<T>(service: ResearchService | undefined, work: (service: ResearchService) => Promise<T>): Promise<T> {
  return service === undefined ? Promise.reject(noService()) : work(service);
}

/** `service` is absent when the API runs without a research service: each operation of a run then answers `500`. */
export function createRouteHandlers(capabilities: RunCapabilities, stream: StreamTiming, service?: ResearchService): RouteHandlers {
  return {
    getHealth: () => Response.json({ ok: true, service: 'deep-sprinter' }),

    getOpenApiDocument: () =>
      new Response(`${JSON.stringify(openapiDocument, null, 2)}\n`, {
        headers: { 'Content-Type': 'application/json' },
      }),

    getCapabilities: async () => jsonBody(RunCapabilitiesSchema, service === undefined ? capabilities : await service.getCapabilities()),

    createRun: async ({ request, principal }) => {
      const input = await readCreateRunInput(request);
      return withService(service, async (research) => {
        const run = await publicRunOf(research, principal.ownerId, await research.createRun(principal.ownerId, input));
        return jsonBody(ResearchRunSchema, run, { status: 202, headers: { Location: run.links.self, 'Retry-After': RETRY_AFTER_SECONDS } });
      });
    },

    listRuns: async ({ url, principal }) => {
      const limit = parseLimit(url.searchParams.get('limit'));
      const cursor = decodeCursor(url.searchParams.get('cursor'));
      return withService(service, async (research) => {
        // The service checks the shape of the decoded cursor.
        const page = await research.listRuns(principal.ownerId, { limit, ...(cursor === undefined ? {} : { cursor: cursor as RunCursor }) });
        const data = [];
        for (const snapshot of page.runs) data.push(await publicRunOf(research, principal.ownerId, snapshot));
        return jsonBody(ResearchRunListSchema, { data, nextCursor: page.nextCursor === null ? null : encodeCursor(page.nextCursor) });
      });
    },

    getRun: ({ params, principal }) =>
      withService(service, async (research) =>
        jsonBody(ResearchRunSchema, await publicRunOf(research, principal.ownerId, await research.getRun(principal.ownerId, params.id))),
      ),

    deleteRun: ({ params, principal }) =>
      withService(service, async (research) => {
        await research.deleteRun(principal.ownerId, params.id);
        return new Response(null, { status: 204 });
      }),

    listSources: ({ params, principal }) =>
      withService(service, async (research) =>
        jsonBody(SourceListSchema, { data: (await research.listSources(principal.ownerId, params.id)).map(publicSource) }),
      ),

    listEvents: async ({ url, params, principal }) => {
      const afterSeq = parseEventCursor(url.searchParams.get('after'));
      const limit = parseLimit(url.searchParams.get('limit'));
      return withService(service, async (research) =>
        jsonBody(ResearchEventsSchema, { data: (await research.listEvents(principal.ownerId, params.id, { ...(afterSeq === undefined ? {} : { afterSeq }), limit })).map(publicEvent) }),
      );
    },

    streamRunEvents: async ({ request, url, params, principal }) => {
      const after = url.searchParams.get('after');
      const queryCursor = parseEventCursor(after);
      const headerCursor = parseEventCursor(request.headers.get('Last-Event-ID'), 'Last-Event-ID', 'lastEventId');
      if (service === undefined) throw noService();
      // The run is read before the stream opens: an unknown run answers `404 not_found` at once.
      const run = await service.getRun(principal.ownerId, params.id);
      // `after` wins when the request has both cursors.
      const cursor = (after === null ? headerCursor : queryCursor) ?? 0;
      const events = (afterSeq: number, limit: number): Promise<RunEvent[]> =>
        service.listEvents(principal.ownerId, run.id, { afterSeq, limit });
      return new Response(eventStream({ events }, run, cursor, stream, request.signal), { headers: STREAM_HEADERS });
    },

    getReport: ({ params, principal }) =>
      withService(service, async (research) => {
        const snapshot = await research.getRun(principal.ownerId, params.id);
        return jsonBody(ResearchRunReportSchema, publicReport(snapshot, await research.getReport(principal.ownerId, params.id)));
      }),

    finalizeRun: ({ params, principal }) =>
      withService(service, async (research) => {
        const snapshot = await research.finalizeRun(principal.ownerId, params.id);
        return jsonBody(ResearchRunReportSchema, publicReport(snapshot, await research.getReport(principal.ownerId, params.id)));
      }),

    cancelRun: ({ params, principal }) =>
      withService(service, async (research) =>
        jsonBody(ResearchRunSchema, await publicRunOf(research, principal.ownerId, await research.cancelRun(principal.ownerId, params.id))),
      ),
  };
}
