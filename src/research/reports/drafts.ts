import type { DraftInput, ReportChunk, ReportDraft, ReportResult } from './types';

/**
 * Reassembles the chunks of one draft into its text.
 *
 * The chunks can arrive in any order. Each `offset` counts Unicode code points, so the text is exact when a chunk
 * ends between the two halves of a character outside the Basic Multilingual Plane. The rules are the rules of the
 * `report.delta` event (spec.md §8.2):
 * - A chunk that the draft already has changes nothing, so a replay gives the same text.
 * - A gap, an overlap with other text, or a chunk of another version gives an error.
 */
export function reassembleDraft(version: number, chunks: readonly ReportChunk[]): ReportResult<string> {
  const ordered: { offset: number; points: readonly string[] }[] = [];
  for (const chunk of chunks) {
    if (typeof chunk.text !== 'string' || !Number.isSafeInteger(chunk.offset) || chunk.offset < 0) {
      return {
        success: false,
        error: {
          code: 'invalid_chunk',
          message: `A chunk of draft ${version} needs text and an offset that is an integer of 0 or more.`,
        },
      };
    }
    if (chunk.version !== version) {
      return {
        success: false,
        error: { code: 'version_mismatch', message: `A chunk has version ${chunk.version} in draft ${version}.` },
      };
    }
    // A chunk without text has no position in the draft.
    if (chunk.text !== '') ordered.push({ offset: chunk.offset, points: Array.from(chunk.text) });
  }
  // The sort is stable, so a chunk that arrives again comes after the first copy.
  ordered.sort((a, b) => a.offset - b.offset);

  const points: string[] = [];
  for (const chunk of ordered) {
    // The text has `end` code points so far.
    const end = points.length;
    const overlap = Math.min(chunk.points.length, end - chunk.offset);
    if (overlap < 0) {
      const missing = chunk.offset - end;
      return {
        success: false,
        error: {
          code: 'gap',
          message: `Draft ${version} is missing ${missing} ${missing === 1 ? 'character' : 'characters'} at position ${end}.`,
          offset: end,
          missing,
        },
      };
    }
    for (let index = 0; index < overlap; index++) {
      if (points[chunk.offset + index] !== chunk.points[index]) {
        return {
          success: false,
          error: {
            code: 'overlap',
            message: `A chunk of draft ${version} starts at position ${chunk.offset}, where the draft has other text.`,
          },
        };
      }
    }
    for (let index = overlap; index < chunk.points.length; index++) points.push(chunk.points[index]);
  }
  return { success: true, value: points.join('') };
}

/** Makes a draft from the chunks that the writer streamed. The draft is unverified. */
export function draftFromChunks(input: DraftInput): ReportResult<ReportDraft> {
  const result = reassembleDraft(input.version, input.chunks);
  if (!result.success) return result;
  const { runId, version, origin, completion } = input;
  return { success: true, value: { runId, version, origin, completion, text: result.value } };
}
