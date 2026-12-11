// ABOUTME: Reads the rules of robots.txt that apply to this client and tells whether they permit the read of a page.
// ABOUTME: The rules follow RFC 9309: the groups that name the product token of the client, or else the groups of `*`.

/** The product token of the client. A group of a file of robots that names it applies to the client. */
export const PRODUCT_TOKEN = 'deep-sprinter';

interface AccessRule {
  readonly allow: boolean;
  /** The length of the pattern: the rule with the longest pattern decides (RFC 9309, §2.2.2). */
  readonly length: number;
  readonly pattern: string;
}

/** The rules of one host that apply to the client. */
export interface RobotsRules {
  readonly access: readonly AccessRule[];
  /** The least time in milliseconds between two requests of the client to the host. It is 0 when the host states no time. */
  readonly delayMs: number;
}

/** The rules of a host that states no rule: each page is permitted. */
export const NO_RULES: RobotsRules = Object.freeze({ access: Object.freeze([]), delayMs: 0 });
/** The rules of a host whose file of robots the adapter cannot read: no page is permitted (RFC 9309, §2.3.1.4). */
export const NO_ACCESS: RobotsRules = Object.freeze({ access: Object.freeze([{ allow: false, length: 0, pattern: '' }]), delayMs: 0 });

// A line of the file: a name that the client reads, a colon and its value.
const LINE = /^[ \t]*(user-agent|allow|disallow|crawl-delay)[ \t]*:[ \t]*(.*)$/i;
const PERCENT_ENCODED = /%[0-9a-f]{2}/g;
const OUTSIDE_ASCII = /[^\x00-\x7f]+/g;
// The characters that a link needs no code for (RFC 3986, "unreserved").
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/**
 * The text in the form that the rules and the path of a link share (RFC 9309, §2.2.2): a character outside ASCII is a
 * percent-encoded byte, a percent-encoded byte of a character that needs no code is that character, and the code of
 * each other percent-encoded byte is in capital letters.
 */
function encoded(text: string): string {
  return text
    .replace(OUTSIDE_ASCII, (run) => Array.from(new TextEncoder().encode(run), (byte) => `%${byte.toString(16).toUpperCase()}`).join(''))
    .replace(PERCENT_ENCODED, (code) => {
      const character = String.fromCharCode(Number.parseInt(code.slice(1), 16));
      return UNRESERVED.test(character) ? character : code.toUpperCase();
    });
}

/** The part of a link that the rules of robots match: its path and its query, without the fragment that goes to no host. */
export function pathOfLink(url: URL): string {
  return encoded(`${url.pathname}${url.search}`);
}

/**
 * `true` when the pattern of robots matches the path from its first character. `*` is a run of any characters, and
 * `$` at the end of the pattern is the end of the path. The match finds each part of the pattern where it starts first.
 * It uses no regular expression: a pattern is text of a third party.
 */
function matches(pattern: string, path: string): boolean {
  const atEnd = pattern.endsWith('$');
  const parts = (atEnd ? pattern.slice(0, -1) : pattern).split('*');
  let at = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (atEnd && index === parts.length - 1) return path.length - part.length >= at && path.startsWith(part, path.length - part.length);
    const found = index === 0 ? (path.startsWith(part) ? 0 : -1) : path.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return true;
}

/**
 * The rules of a file of robots that apply to a client. The rules of each group that names the token of the client
 * make one group. When no group names the token, the rules of the groups of `*` apply (RFC 9309, §2.2.1).
 *
 * A group starts at a line `user-agent` and it ends at the next line `user-agent` that follows a rule. A rule before
 * the first group applies to no client. A comment starts at `#`. A line with another record, as a sitemap, is no rule,
 * and it ends no group.
 */
export function robotsRulesOf(text: string, token: string): RobotsRules {
  const groups: { names: string[]; rules: { name: string; value: string }[] }[] = [];
  let group: { names: string[]; rules: { name: string; value: string }[] } | undefined;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const [, name, value] = LINE.exec(line.replace(/#.*$/, '').trim()) ?? [];
    if (name === undefined) continue;
    const key = name.toLowerCase();
    if (key === 'user-agent') {
      if (group === undefined || group.rules.length > 0) {
        group = { names: [], rules: [] };
        groups.push(group);
      }
      group.names.push(value.trim().toLowerCase());
    } else if (group !== undefined) {
      group.rules.push({ name: key, value });
    }
  }
  const sought = token.toLowerCase();
  const named = groups.filter((candidate) => candidate.names.some((name) => name !== '*' && sought.includes(name)));
  const applicable = named.length > 0 ? named : groups.filter((candidate) => candidate.names.includes('*'));
  const access: AccessRule[] = [];
  let delayMs = 0;
  for (const candidate of applicable) {
    for (const rule of candidate.rules) {
      if (rule.name === 'crawl-delay') {
        const seconds = Number(rule.value);
        if (seconds > 0 && Number.isFinite(seconds)) delayMs = Math.max(delayMs, seconds * 1000);
        continue;
      }
      // A rule without a pattern states no rule (RFC 9309, §2.2.2): it permits each page.
      if (rule.value === '') continue;
      const pattern = encoded(rule.value);
      access.push({ allow: rule.name === 'allow', length: pattern.length, pattern });
    }
  }
  return { access, delayMs };
}

/**
 * `true` when the rules of a host permit the read of the path of a page. The rule with the longest pattern that
 * matches the path decides. When two rules have a pattern of the same length, the rule that permits the page decides
 * (RFC 9309, §2.2.2). A path that no rule matches is permitted.
 */
export function permits(rules: RobotsRules, path: string): boolean {
  let best: AccessRule | undefined;
  for (const rule of rules.access) {
    if (matches(rule.pattern, path) && (best === undefined || rule.length > best.length || (rule.length === best.length && rule.allow))) best = rule;
  }
  return best?.allow ?? true;
}
