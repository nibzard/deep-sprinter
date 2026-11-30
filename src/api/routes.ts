import type { RunCapabilities } from '../research/runs/index';
import type { ResearchService, RunCursor } from '../service/index';
import { RunCapabilitiesSchema } from '../service/validation/schemas';
import openapiDocument from './openapi.json';
import { notImplemented } from './problems';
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

/** The minimum time in seconds before the client polls the run again: `Retry-After` of the create response. */
const RETRY_AFTER_SECONDS = '5';

/** Runs the work with the research service. Without a service, the operation answers `501 not_implemented`. */
function withService<T>(
  service: ResearchService | undefined,
  operationId: string,
  work: (service: ResearchService) => Promise<T>,
): Promise<T> {
  return service === undefined ? Promise.reject(notImplemented(operationId)) : work(service);
}

export function createRouteHandlers(capabilities: RunCapabilities, service?: ResearchService): RouteHandlers {
  return {
    getHealth: () => Response.json({ ok: true, service: 'deep-sprinter' }),

    getOpenApiDocument: () =>
      new Response(`${JSON.stringify(openapiDocument, null, 2)}\n`, {
        headers: { 'Content-Type': 'application/json' },
      }),

    getCapabilities: async () => jsonBody(RunCapabilitiesSchema, service === undefined ? capabilities : await service.getCapabilities()),

    createRun: async ({ request, principal }) => {
      const input = await readCreateRunInput(request);
      return withService(service, 'createRun', async (research) => {
        const run = await publicRunOf(research, principal.ownerId, await research.createRun(principal.ownerId, input));
        return jsonBody(ResearchRunSchema, run, { status: 202, headers: { Location: run.links.self, 'Retry-After': RETRY_AFTER_SECONDS } });
      });
    },

    listRuns: async ({ url, principal }) => {
      const limit = parseLimit(url.searchParams.get('limit'));
      const cursor = decodeCursor(url.searchParams.get('cursor'));
      return withService(service, 'listRuns', async (research) => {
        // The service checks the shape of the decoded cursor.
        const page = await research.listRuns(principal.ownerId, { limit, ...(cursor === undefined ? {} : { cursor: cursor as RunCursor }) });
        const data = [];
        for (const snapshot of page.runs) data.push(await publicRunOf(research, principal.ownerId, snapshot));
        return jsonBody(ResearchRunListSchema, { data, nextCursor: page.nextCursor === null ? null : encodeCursor(page.nextCursor) });
      });
    },

    getRun: ({ params, principal }) =>
      withService(service, 'getRun', async (research) =>
        jsonBody(ResearchRunSchema, await publicRunOf(research, principal.ownerId, await research.getRun(principal.ownerId, params.id))),
      ),

    deleteRun: ({ params, principal }) =>
      withService(service, 'deleteRun', async (research) => {
        await research.deleteRun(principal.ownerId, params.id);
        return new Response(null, { status: 204 });
      }),

    listSources: ({ params, principal }) =>
      withService(service, 'listSources', async (research) =>
        jsonBody(SourceListSchema, { data: (await research.listSources(principal.ownerId, params.id)).map(publicSource) }),
      ),

    listEvents: async ({ url, params, principal }) => {
      const afterSeq = parseEventCursor(url.searchParams.get('after'));
      const limit = parseLimit(url.searchParams.get('limit'));
      return withService(service, 'listEvents', async (research) =>
        jsonBody(ResearchEventsSchema, { data: (await research.listEvents(principal.ownerId, params.id, { ...(afterSeq === undefined ? {} : { afterSeq }), limit })).map(publicEvent) }),
      );
    },

    streamRunEvents: ({ request, url }) => {
      parseEventCursor(url.searchParams.get('after'));
      parseEventCursor(request.headers.get('Last-Event-ID'), 'Last-Event-ID', 'lastEventId');
      throw notImplemented('streamRunEvents');
    },

    getReport: ({ params, principal }) =>
      withService(service, 'getReport', async (research) => {
        const snapshot = await research.getRun(principal.ownerId, params.id);
        return jsonBody(ResearchRunReportSchema, publicReport(snapshot, await research.getReport(principal.ownerId, params.id)));
      }),

    finalizeRun: ({ params, principal }) =>
      withService(service, 'finalizeRun', async (research) => {
        const snapshot = await research.finalizeRun(principal.ownerId, params.id);
        return jsonBody(ResearchRunReportSchema, publicReport(snapshot, await research.getReport(principal.ownerId, params.id)));
      }),

    cancelRun: ({ params, principal }) =>
      withService(service, 'cancelRun', async (research) =>
        jsonBody(ResearchRunSchema, await publicRunOf(research, principal.ownerId, await research.cancelRun(principal.ownerId, params.id))),
      ),
  };
}
