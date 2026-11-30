import type { ResearchDossier } from '../../research/evidence/index';
import type { ReportChunk } from '../../research/reports/index';
import { ProviderError } from '../errors';
import type { CallContext, ReportWriter, TextModel, WriterDraft } from '../index';
import { writerContextOf } from './context';
import { writerMessages } from './prompts';

/** The operation of the attempt ledger for the call of a report writer (spec.md §7.1: `research.synthesize`). */
export const WRITER_OPERATION = 'synthesize' as const;

/** The first of the two code units of a character outside the Basic Multilingual Plane. */
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/**
 * Makes the chunks of one draft from the pieces of a text stream. This is the only place that makes the chunks of a
 * draft, and it has the rules of the `report.delta` event (spec.md §8.2):
 * - Each piece that the model writes is one chunk, and only that piece: no copy, no other text.
 * - `offset` is the position of the piece in the draft, in Unicode code points from the start of the draft. A piece can
 *   hold a character outside the Basic Multilingual Plane, which counts as one code point and as two code units.
 * - A piece that ends between the two code units of such a character gives its high surrogate to the next chunk. Each
 *   chunk is well-formed text: the store of PostgreSQL refuses a lone surrogate.
 * - A high surrogate that no next piece completes is the last chunk, so the text of the model stays exact and the count
 *   of the code points of the draft stays the same.
 * - Each chunk has the number of the draft.
 * A piece without text has no position in the draft, so it gives no chunk.
 */
export async function* reportChunksOf(pieces: AsyncIterable<string>, version: number): AsyncGenerator<ReportChunk, void, void> {
  const source = pieces[Symbol.asyncIterator]();
  let offset = 0;
  // The high surrogate at the end of a piece. It is the first character of the next chunk.
  let held = '';
  let failure: { readonly error: unknown } | undefined;
  try {
    for (;;) {
      let step: IteratorResult<string>;
      try {
        step = await source.next();
      } catch (error) {
        failure = { error };
        break;
      }
      if (step.done) break;
      const text = held + step.value;
      held = isHighSurrogate(text.charCodeAt(text.length - 1)) ? text.slice(-1) : '';
      const body = held === '' ? text : text.slice(0, -1);
      // A piece without text, or a piece that holds the high surrogate only, gives no chunk.
      if (body === '') continue;
      yield { version, offset, text: body };
      offset += Array.from(body).length;
    }
    // The stream ended, or it failed, after a high surrogate. The chunk comes before the error.
    if (held !== '') yield { version, offset, text: held };
    if (failure !== undefined) throw failure.error;
  } finally {
    // A consumer that stopped reading closes the stream of the model. Nothing is added to the draft then.
    await source.return?.().catch(() => undefined);
  }
}

/**
 * Makes a report writer on a model that writes text (spec.md §5.3). The `default` writer is the one on the research
 * model of the run. The `sota` writer is the one on the frontier model of the deployment.
 *
 * The request of the writer has the instructions and the context of the dossier. The citation index of the context has
 * the identifiers of the index of the dossier, so a citation in a draft resolves against the dossier.
 */
export function createModelReportWriter(model: TextModel): ReportWriter {
  return Object.freeze({
    async *stream(dossier: ResearchDossier, context: CallContext, draft: WriterDraft): AsyncGenerator<ReportChunk, void, void> {
      const writerContext = writerContextOf(dossier);
      // Without a source that a claim cites, the model can cite no source, and the report would be unsourced (spec.md §7.3).
      if (writerContext.sources.length === 0) {
        throw new ProviderError('invalid_input', {
          provider: model.provider,
          operation: WRITER_OPERATION,
          detail: 'dossier',
          message: 'The dossier has no supported claim with a passage of a captured source, so a report would cite no source.',
          sent: false,
        });
      }
      const messages = writerMessages(writerContext, draft.mode);
      yield* reportChunksOf(model.streamText({ task: 'report', mode: draft.mode, messages }, context), draft.version);
    },
  });
}
