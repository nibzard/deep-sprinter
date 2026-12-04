import { PersistenceError } from './errors';

// A run row keeps the configuration of the run and the limits that a client sent. A key of a provider, a password or
// a prompt has no place in them. The names below name such a member in any part of a name, with or without separators
// and in any case.
const SECRET_PARTS = [
  'secret',
  'password',
  'passwd',
  'apikey',
  'authorization',
  'credential',
  'privatekey',
  'accesstoken',
  'refreshtoken',
  'apitoken',
  'authtoken',
  'sessiontoken',
  'bearer',
  'cookie',
];

// These names are a secret or a prompt only when they are the complete name.
const SECRET_NAMES: ReadonlySet<string> = new Set(['key', 'auth', 'messages']);

// The counts of tokens that a model reports, for example `maxTokens` or `cacheReadTokens`. They are not credentials.
// A name that is only `token` or `tokens`, or that has another word before it, can be a credential.
const TOKEN_COUNT = /^(?:cache|context|input|limit|max|output|prompt|read|reasoning|total)+tokens?$/;

// A value that has the form of a common credential. Research text does not start with one.
const SECRET_VALUES = [
  /^sk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}$/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  /^AIza[0-9A-Za-z_-]{35}$/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}$/,
  /^Bearer\s+\S+/i,
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s/]+@/i,
];

function isSecretName(name: string): boolean {
  // The case and the separators of a name do not matter: `max_tokens` and `maxTokens` are the same name.
  const plain = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (TOKEN_COUNT.test(plain)) return false;
  if (SECRET_PARTS.some((part) => plain.includes(part))) return true;
  if (SECRET_NAMES.has(plain) || plain.startsWith('prompt') || plain.endsWith('prompt')) return true;
  return plain.includes('token');
}

function isSecretValue(value: string): boolean {
  return SECRET_VALUES.some((pattern) => pattern.test(value));
}

/**
 * Refuses a value that has a secret or a prompt. The store calls it for each object that it writes to a run row or
 * to the input of a task. It does not call it for public text, because research text can quote a credential.
 */
export function refuseSecrets(value: unknown, where: string): void {
  if (Array.isArray(value)) {
    for (const item of value) refuseSecrets(item, where);
    return;
  }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string' && isSecretValue(value)) {
      throw new PersistenceError('invalid', `${where} has a value that has the form of a credential. The store does not write it.`);
    }
    return;
  }
  for (const [name, member] of Object.entries(value)) {
    if (isSecretName(name)) {
      throw new PersistenceError('invalid', `${where} has the member "${name}". A run row does not store a secret or a prompt.`);
    }
    refuseSecrets(member, `${where}.${name}`);
  }
}
