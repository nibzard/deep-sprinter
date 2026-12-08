/** A rolling UTC window explicitly requested in a research question. */
export interface ResearchTimeWindow {
  readonly start: string;
  readonly end: string;
}

const DAY_MS = 86_400_000;

export function researchTimeWindow(question: string, referenceTime: string): ResearchTimeWindow | undefined {
  const stated = /\b(?:last|past)\s+(\d{1,3})[ -]+(hours?|days?|weeks?)\b/gi;
  const matches = [...question.matchAll(stated)];
  if (matches.length !== 1) return undefined;
  const count = Number(matches[0]![1]);
  const unit = matches[0]![2]!.toLowerCase();
  const end = Date.parse(referenceTime);
  if (count === 0 || !Number.isFinite(end)) return undefined;
  const unitMs = unit.startsWith('hour') ? DAY_MS / 24 : unit.startsWith('day') ? DAY_MS : 7 * DAY_MS;
  return { start: new Date(end - count * unitMs).toISOString(), end: new Date(end).toISOString() };
}

/** A date without a time qualifies only when that whole date lies inside the window. */
export function timeInResearchWindow(value: string, window: ResearchTimeWindow): boolean {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!dateOnly && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const first = Date.parse(value);
  const calendarDate = Date.parse(value.slice(0, 10));
  if (!Number.isFinite(first) || !Number.isFinite(calendarDate) || new Date(calendarDate).toISOString().slice(0, 10) !== value.slice(0, 10)) return false;
  const last = dateOnly ? first + DAY_MS - 1 : first;
  return first >= Date.parse(window.start) && last <= Date.parse(window.end);
}
