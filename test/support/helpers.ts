import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/db.ts';
import { createServer } from '../../src/http.ts';
import { Wallet } from '../../src/wallet.ts';

export interface Fixture {
  dir: string;
  dbPath: string;
  db: DatabaseSync;
  wallet: Wallet;
  cleanup: () => void;
}

/** A real database file in a temp directory (not :memory:) so restart and multi-connection tests are honest. */
export function newFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-test-'));
  const dbPath = join(dir, 'wallet.db');
  const db = openDatabase(dbPath);
  const wallet = new Wallet(db);
  return {
    dir,
    dbPath,
    db,
    wallet,
    cleanup() {
      try {
        db.close();
      } catch {
        // already closed by the test
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface Api extends Fixture {
  url: string;
  server: Server;
  stop: () => Promise<void>;
}

export async function startApi(existing?: Fixture): Promise<Api> {
  const fixture = existing ?? newFixture();
  const server = createServer(fixture.wallet);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    ...fixture,
    url: `http://127.0.0.1:${address.port}`,
    server,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fixture.cleanup();
    },
  };
}

export interface Reply {
  status: number;
  body: any;
  headers: Headers;
}

/** `body` may be an object (sent as JSON) or a string (sent verbatim, for malformed-JSON tests). */
export async function call(
  api: { url: string },
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const hasBody = body !== undefined;
  const response = await fetch(api.url + path, {
    method,
    headers: { ...(hasBody ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(hasBody ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
}

export const makeAccount = (wallet: Wallet, name = 'Test') => (wallet.createAccount(name).body as { id: string }).id;

export function fund(wallet: Wallet, accountId: string, amountPaise: number): void {
  wallet.deposit(accountId, amountPaise);
}

export const balanceOf = (wallet: Wallet, accountId: string) => wallet.getAccount(accountId).balancePaise;

/** Run `fn`, require it to throw an AppError-shaped error with this code, and return it. */
export function assertRefused(fn: () => unknown, status: number, code: string): void {
  assert.throws(fn, (error: any) => {
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    assert.equal(error.status, status);
    return true;
  });
}

/**
 * The accounting invariants. Run after any scenario: if money ever appeared, vanished, or went negative,
 * one of these fails and names the account.
 */
export function assertInvariants(db: DatabaseSync): void {
  const rows = (sql: string) => db.prepare(sql).all() as Array<Record<string, unknown>>;

  const drift = rows(`
    SELECT a.id, a.balance_paise AS balance, COALESCE(SUM(e.amount_paise), 0) AS ledger
    FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
    GROUP BY a.id HAVING balance <> ledger`);
  assert.equal(drift.length, 0, `balance differs from its ledger: ${JSON.stringify(drift)}`);

  const negative = rows('SELECT id, balance_paise FROM accounts WHERE balance_paise < 0');
  assert.equal(negative.length, 0, `negative balances: ${JSON.stringify(negative)}`);

  const unbalanced = rows(`
    SELECT t.id, COUNT(e.id) AS entries, COALESCE(SUM(e.amount_paise), 0) AS net
    FROM transfers t LEFT JOIN ledger_entries e ON e.transfer_id = t.id
    GROUP BY t.id HAVING entries <> 2 OR net <> 0`);
  assert.equal(unbalanced.length, 0, `transfers whose entries do not net to zero: ${JSON.stringify(unbalanced)}`);

  // Conservation of money: everything in the system came from a deposit; transfers only move it around.
  const [totals] = rows(`
    SELECT (SELECT COALESCE(SUM(balance_paise), 0) FROM accounts) AS held,
           (SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE kind = 'deposit') AS deposited`);
  assert.equal(totals!.held, totals!.deposited, 'total held must equal total deposited');
}
