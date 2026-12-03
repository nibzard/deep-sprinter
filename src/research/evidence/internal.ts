/** An empty list that no code can change. */
export const NOTHING: readonly never[] = Object.freeze([]);

/** Freezes `value` and each value below it. The ledger holds plain data only, so the result stays valid JSON data. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function copyPlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyPlain) as unknown as T;
  if (value === null || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) copy[key] = copyPlain(child);
  return copy as T;
}

/** A copy of plain data that shares no array or object with `value`, and that no code can change. */
export function frozenCopy<T>(value: T): T {
  return deepFreeze(copyPlain(value));
}

/** Plain data as text with its keys in a fixed order. The order of the keys of the input does not change the result. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** `true` when two plain values have the same content. An absent optional member equals a member with value `undefined`. */
export function sameContent(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right);
}

// The arrays that grow with a run are copies without a freeze. A frozen array costs much more time in the JavaScript
// engine than a copy, and it iterates more slowly. The type makes the arrays read-only, and the frozen dossier freezes
// each array.
export function appended<T>(base: readonly T[], added: readonly T[]): readonly T[] {
  return added.length === 0 ? base : [...base, ...added];
}
