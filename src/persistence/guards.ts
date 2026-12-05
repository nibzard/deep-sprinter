import { isCredentialValue } from '../service/validation/credentials';
import { PersistenceError } from './errors';

/** The refusal of the guard of the store (spec.md §11): the code is `invalid`, and it comes before the transaction of the write. */
export class GuardedValueError extends PersistenceError {
  constructor(message: string) {
    super('invalid', message);
    this.name = 'GuardedValueError';
  }
}

// A run row keeps the configuration of the run and the limits that a client sent. A key of a provider, a password or
// a prompt has no place in them. The names below name such a member in any part of a name, with or without separators
// and in any case.
const SECRET_PARTS = [
  'secret',
  'password',
  'passwd',
  'passphrase',
  'passcode',
  'pwd',
  'jwt',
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
const SECRET_NAMES: ReadonlySet<string> = new Set(['auth', 'messages']);

// The counts of tokens that a model reports, for example `maxTokens` or `cacheReadTokens`. They are not credentials.
// A name that is only `token` or `tokens`, or that has another word before it, can be a credential.
const TOKEN_COUNT = /^(?:cache|context|input|limit|max|output|prompt|read|reasoning|total)+tokens?$/;

function isSecretName(name: string): boolean {
  // The case and the separators of a name do not matter: `max_tokens` and `maxTokens` are the same name.
  const plain = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (TOKEN_COUNT.test(plain)) return false;
  if (SECRET_PARTS.some((part) => plain.includes(part))) return true;
  // A name that ends in `key` names a key, for example `apiKey`, `privateKey` or `signingKey`.
  if (SECRET_NAMES.has(plain) || plain.endsWith('key') || plain.startsWith('prompt') || plain.endsWith('prompt')) return true;
  return plain.includes('token');
}

/**
 * Refuses a value that has a secret or a prompt. The store calls it for each object that it writes to a run row or
 * to the input of a task. A string is a credential only when the whole string is one, because research text can quote one.
 */
export function refuseSecrets(value: unknown, where: string): void {
  const visit = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      for (const [index, item] of node.entries()) visit(item, `${path}[${index}]`);
      return;
    }
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'string' && isCredentialValue(node)) {
        throw new GuardedValueError(`${where} has a value that has the form of a credential${located(path)}. The store does not write it.`);
      }
      return;
    }
    for (const [name, member] of Object.entries(node)) {
      if (isSecretName(name)) {
        throw new GuardedValueError(`${where} has the member "${path}${name}". A run row does not store a secret or a prompt.`);
      }
      visit(member, `${path}${name}.`);
    }
  };
  visit(value, '');
}

/** The location of a value in the object that the guard reads, when the value is in a member of that object. */
function located(path: string): string {
  return path === '' ? '' : `, at "${path.slice(0, -1)}"`;
}
