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
/** The second of the two code units of such a character. */
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Makes the chunks of one draft from the pieces of a text stream. This is the only place that makes the chunks of a
 * draft, and it has the rules of the `report.delta` event (spec.md §8.2):
 * - Each piece that the model writes is one chunk, and only that piece: no copy, no other text.
 * - `offset` is the position of the piece in the draft, in Unicode code points from the start of the draft. A piece can
 *   hold a character outside the Basic Multilingual Plane, which counts as one code point and as two code units.
 * - A piece that ends between the two code units of such a character gives its high surrogate to the next chunk. Each
 *   chunk is well-formed text: the store of PostgreSQL refuses a lone surrogate.
 * - A high surrogate that no next piece completes is not in the draft. This holds when the stream ends or fails after
 *   it, and when the next piece starts with another code unit. So a chunk has a lone surrogate only where the model
 *   wrote one. The draft has one code point less than the text of the model for each character that no piece completed.
 *   An error of the stream reaches the caller after the last chunk.
 * - Each chunk has the number of the draft.
 * A piece without text has no position in the draft, so it gives no chunk.
 */
export async function* reportChunksOf(pieces: AsyncIterable<string>, version: number): AsyncGenerator<ReportChunk, void, void> {
  const source = pieces[Symbol.asyncIterator]();
  let offset = 0;
  // The high surrogate at the end of a piece. It is the first character of the next chunk. When the stream ends or
  // fails after it, or when the next piece starts with another code unit, it is not in the draft.
  let held = '';
  try {
    for (;;) {
      const step = await source.next();
      if (step.done) break;
      // The held surrogate stays for a piece that completes its character, and for a piece without text. Each other
      // piece starts with another code unit, so the surrogate is not in the draft.
      const piece = step.value;
      const kept = piece === '' || isLowSurrogate(piece.charCodeAt(0));
      const text = (kept ? held : '') + piece;
      held = isHighSurrogate(text.charCodeAt(text.length - 1)) ? text.slice(-1) : '';
      const body = held === '' ? text : text.slice(0, -1);
      // A piece without text, or a piece that holds the high surrogate only, gives no chunk.
      if (body === '') continue;
      yield { version, offset, text: body };
      offset += Array.from(body).length;
    }
  } finally {
    // A consumer that stopped reading closes the stream of the model. Nothing is added to the draft then.
    await source.return?.().catch(() => undefined);
  }
}

/**
 * Makes a report writer on a model that writes text (spec.md §5.3). The `default` writer is the one on the research
 * model of the run. The `sota` writer is the one on the frontier model of the deployment.
 *
 * The request of the writer has the instructions and the context of the dossier. The context is the projection of the
 * dossier that `writerContextOf` makes, with the budget of the research mode of the draft, or with the budget that the
 * draft states. The citation index of the context has the identifiers of the index of the dossier, so a citation in a
 * draft resolves against the dossier.
 */
export function createModelReportWriter(model: TextModel): ReportWriter {
  return Object.freeze({
    async *stream(dossier: ResearchDossier, context: CallContext, draft: WriterDraft): AsyncGenerator<ReportChunk, void, void> {
      const writerContext = writerContextOf(dossier, draft.mode, draft.budgets?.contextTokens);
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
      const messages = writerMessages(writerContext, draft.mode, draft.repair ?? []);
      const { maxCompletionTokens } = draft.budgets ?? {};
      yield* reportChunksOf(model.streamText({ task: 'report', mode: draft.mode, messages, ...(maxCompletionTokens === undefined ? {} : { maxCompletionTokens }) }, context), draft.version);
    },
  });
}
