import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { isBusyError } from './db.ts';
import { AppError, badRequest, notFound } from './errors.ts';
import {
  fingerprint,
  isAccountId,
  parseCreateAccount,
  parseDeposit,
  parseEntriesQuery,
  parseIdempotencyKey,
  parseTransfer,
} from './validation.ts';
import type { Body } from './validation.ts';
import type { Executed, Wallet } from './wallet.ts';

/** Request bodies here are a few dozen bytes. 16 KiB is generous and stops a client streaming gigabytes at us. */
export const MAX_BODY_BYTES = 16 * 1024;

interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

interface Ctx {
  wallet: Wallet;
  req: IncomingMessage;
  path: string;
  query: URLSearchParams;
  params: string[];
}

interface Route {
  method: string;
  pattern: RegExp;
  handle: (ctx: Ctx) => Promise<Reply> | Reply;
}

const ID = '([^/]+)';

const routes: Route[] = [
  { method: 'GET', pattern: /^\/health$/, handle: () => ({ status: 200, body: { status: 'ok' } }) },
  {
    method: 'POST',
    pattern: /^\/accounts$/,
    async handle(ctx) {
      const { body, idem } = await writeRequest(ctx);
      const { name } = parseCreateAccount(body);
      return fromExecuted(ctx.wallet.createAccount(name, idem));
    },
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/accounts/${ID}$`),
    handle: (ctx) => ({ status: 200, body: ctx.wallet.getAccount(accountIdParam(ctx)) }),
  },
  {
    method: 'POST',
    pattern: new RegExp(`^/accounts/${ID}/deposits$`),
    async handle(ctx) {
      const accountId = accountIdParam(ctx);
      const { body, idem } = await writeRequest(ctx);
      const { amountPaise } = parseDeposit(body);
      return fromExecuted(ctx.wallet.deposit(accountId, amountPaise, idem));
    },
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/accounts/${ID}/entries$`),
    handle(ctx) {
      const accountId = accountIdParam(ctx);
      const { limit, before } = parseEntriesQuery(ctx.query);
      return { status: 200, body: ctx.wallet.listEntries(accountId, limit, before) };
    },
  },
  {
    method: 'POST',
    pattern: /^\/transfers$/,
    async handle(ctx) {
      const { body, idem } = await writeRequest(ctx);
      const { fromAccountId, toAccountId, amountPaise } = parseTransfer(body);
      return fromExecuted(ctx.wallet.transfer(fromAccountId, toAccountId, amountPaise, idem));
    },
  },
];

/** A malformed id can never exist, so it is a plain 404, the same answer as an unknown id (no format probing). */
function accountIdParam(ctx: Ctx): string {
  const id = ctx.params[0] ?? '';
  if (!isAccountId(id)) throw notFound('account_not_found', `No account with id ${JSON.stringify(id)}`);
  return id;
}

function fromExecuted(result: Executed): Reply {
  return {
    status: result.status,
    body: result.body,
    ...(result.replayed ? { headers: { 'idempotent-replayed': 'true' } } : {}),
  };
}

/** Everything a POST needs before it can touch the wallet: a valid JSON object body and its idempotency identity. */
async function writeRequest(ctx: Ctx): Promise<{ body: Body; idem: { key: string; fingerprint: string } | undefined }> {
  const contentType = ctx.req.headers['content-type'] ?? '';
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    throw new AppError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  const key = parseIdempotencyKey(headerValue(ctx.req, 'idempotency-key'));
  const body = await readJsonObject(ctx.req);
  return { body, idem: key ? { key, fingerprint: fingerprint('POST', ctx.path, body) } : undefined };
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

async function readJsonObject(req: IncomingMessage): Promise<Body> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw tooLarge();

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw tooLarge(); // chunked bodies have no Content-Length to check up front
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') throw badRequest('empty_body', 'A JSON object body is required');

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest('invalid_json', 'The request body is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('invalid_body', 'The request body must be a JSON object');
  }
  return parsed as Body;
}

const tooLarge = () => new AppError(413, 'payload_too_large', `The request body must not exceed ${MAX_BODY_BYTES} bytes`);

export interface ServerOptions {
  /** Receives one line per request. Omit for silence (tests). */
  log?: (line: string) => void;
}

export function createServer(wallet: Wallet, options: ServerOptions = {}): Server {
  return createHttpServer((req, res) => {
    void respond(wallet, req, res, options.log);
  });
}

async function respond(wallet: Wallet, req: IncomingMessage, res: ServerResponse, log?: (line: string) => void) {
  const startedAt = Date.now();
  const requestId = randomUUID();
  let reply: Reply;
  try {
    reply = await dispatch(wallet, req);
  } catch (error) {
    reply = toReply(error, requestId);
  }

  const payload = JSON.stringify(reply.body);
  res.writeHead(reply.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store', // balances are live data; never let a proxy or browser serve a stale one
    'x-content-type-options': 'nosniff',
    'x-request-id': requestId,
    // An unread request body on a refused request (413, 415) must not be left to confuse the next request.
    ...(reply.status === 413 || reply.status === 415 ? { connection: 'close' } : {}),
    ...reply.headers,
  });
  res.end(payload);
  // Method and path only. Bodies and the Idempotency-Key stay out of logs.
  log?.(`${req.method} ${(req.url ?? '').split('?')[0]} ${reply.status} ${Date.now() - startedAt}ms ${requestId}`);
}

async function dispatch(wallet: Wallet, req: IncomingMessage): Promise<Reply> {
  const method = req.method ?? 'GET';
  const rawUrl = req.url ?? '/';
  const split = rawUrl.indexOf('?');
  const path = split === -1 ? rawUrl : rawUrl.slice(0, split);
  const query = new URLSearchParams(split === -1 ? '' : rawUrl.slice(split + 1));

  const matching = routes.filter((route) => route.pattern.test(path));
  if (matching.length === 0) throw notFound('route_not_found', `No route for ${path}`);

  const route = matching.find((candidate) => candidate.method === method);
  if (!route) {
    const allow = matching.map((candidate) => candidate.method).join(', ');
    throw new AppError(405, 'method_not_allowed', `${method} is not allowed here; use ${allow}`, {
      details: { allow: matching.map((candidate) => candidate.method) },
    });
  }
  const params = route.pattern.exec(path)!.slice(1);
  return route.handle({ wallet, req, path, query, params });
}

function toReply(error: unknown, requestId: string): Reply {
  if (error instanceof AppError) {
    const headers: Record<string, string> = {};
    if (error.status === 405) headers.allow = (error.details?.allow as string[]).join(', ');
    return { status: error.status, body: error.toBody(), headers };
  }
  if (isBusyError(error)) {
    // Another writer held the lock for longer than the busy timeout. Nothing was changed; the client may retry.
    return {
      status: 503,
      body: { error: { code: 'busy', message: 'The service is busy; retry shortly' } },
      headers: { 'retry-after': '1' },
    };
  }
  // A bug or an unexpected failure. The client gets an opaque id; the details stay in our logs.
  console.error(`[${requestId}] unexpected error`, error);
  return {
    status: 500,
    body: { error: { code: 'internal_error', message: `Something went wrong. Quote request id ${requestId}` } },
  };
}
