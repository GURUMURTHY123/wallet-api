import { createHash } from 'node:crypto';
import { badRequest } from './errors.ts';
import { assertAmount } from './money.ts';

export type Body = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isAccountId = (value: string) => UUID.test(value);

/** A typo like `amout` must be an error, not a silently ignored field that becomes "amount missing". */
function onlyKnown(body: Body, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw badRequest('unknown_field', `Unknown field(s): ${unknown.map((k) => JSON.stringify(k)).join(', ')}`, {
      allowed,
    });
  }
}

function requireString(body: Body, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw badRequest('invalid_field', `${field} is required and must be a string`);
  }
  return value;
}

export function parseCreateAccount(body: Body): { name: string } {
  onlyKnown(body, ['name']);
  const name = requireString(body, 'name').trim();
  if (name.length < 1 || name.length > 100) {
    throw badRequest('invalid_field', 'name must be 1 to 100 characters (spaces at the ends are trimmed)');
  }
  // Control characters (newlines, NUL, escape codes) in a name end up in logs and terminals.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) {
    throw badRequest('invalid_field', 'name must not contain control characters');
  }
  return { name };
}

export function parseDeposit(body: Body): { amountPaise: number } {
  onlyKnown(body, ['amountPaise']);
  return { amountPaise: assertAmount(body.amountPaise) };
}

export function parseTransfer(body: Body): { fromAccountId: string; toAccountId: string; amountPaise: number } {
  onlyKnown(body, ['fromAccountId', 'toAccountId', 'amountPaise']);
  return {
    fromAccountId: requireString(body, 'fromAccountId'),
    toAccountId: requireString(body, 'toAccountId'),
    amountPaise: assertAmount(body.amountPaise),
  };
}

/** Printable ASCII with no spaces, 1 to 255 chars. A repeated header arrives as "a, b" and fails the no-space rule. */
export function parseIdempotencyKey(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (!/^[\x21-\x7e]{1,255}$/.test(header)) {
    throw badRequest(
      'invalid_idempotency_key',
      'Idempotency-Key must be 1 to 255 printable ASCII characters with no spaces (a UUID is ideal)',
    );
  }
  return header;
}

export function parseEntriesQuery(query: URLSearchParams): { limit: number; before: number | undefined } {
  for (const name of new Set(query.keys())) {
    if (name !== 'limit' && name !== 'before') {
      throw badRequest('unknown_query_parameter', `Unknown query parameter ${JSON.stringify(name)}`, {
        allowed: ['limit', 'before'],
      });
    }
    if (query.getAll(name).length > 1) {
      throw badRequest('invalid_query_parameter', `${name} was given more than once`);
    }
  }
  const integer = (name: string, min: number, max: number): number | undefined => {
    const raw = query.get(name);
    if (raw === null) return undefined;
    if (!/^[0-9]{1,15}$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      throw badRequest('invalid_query_parameter', `${name} must be a whole number from ${min} to ${max}`);
    }
    return Number(raw);
  };
  return { limit: integer('limit', 1, 100) ?? 50, before: integer('before', 1, Number.MAX_SAFE_INTEGER) };
}

/** JSON with object keys sorted at every level, so `{"a":1,"b":2}` and `{ "b": 2, "a": 1 }` hash alike. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Body)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function fingerprint(method: string, path: string, body: Body): string {
  return createHash('sha256').update(`${method} ${path}\n${canonicalJson(body)}`).digest('hex');
}
