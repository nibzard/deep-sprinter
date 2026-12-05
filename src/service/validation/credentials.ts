// Each pattern needs the whole value, so research text that quotes a credential passes, as `Bearer bonds vs registered bonds`.
const CREDENTIAL_VALUES: readonly RegExp[] = Object.freeze([
  /^sk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}$/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  /^AIza[0-9A-Za-z_-]{35}$/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}$/,
  // The token has at least 20 characters and no whitespace.
  /^Bearer\s+[A-Za-z0-9._~+/=-]{20,}$/i,
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s/]+@/i,
]);

/** `true` when the whole `value` has the form of a common credential. */
export function isCredentialValue(value: string): boolean {
  return CREDENTIAL_VALUES.some((pattern) => pattern.test(value));
}
