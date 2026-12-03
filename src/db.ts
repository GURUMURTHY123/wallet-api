import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_BALANCE_PAISE } from './money.ts';

const SCHEMA_VERSION = 1;

/**
 * The schema is the last line of defence, not the first. The service checks everything and returns
 * friendly errors; these constraints make sure a bug in the service (or a person with a SQL prompt)
 * still cannot create negative money, an unbalanced transfer or a rewritten history.
 */
const SCHEMA = `
CREATE TABLE accounts (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  balance_paise INTEGER NOT NULL DEFAULT 0
                CHECK (balance_paise >= 0 AND balance_paise <= ${MAX_BALANCE_PAISE}),
  created_at    TEXT NOT NULL
) STRICT;

CREATE TABLE transfers (
  id              TEXT PRIMARY KEY,
  from_account_id TEXT NOT NULL REFERENCES accounts (id),
  to_account_id   TEXT NOT NULL REFERENCES accounts (id),
  amount_paise    INTEGER NOT NULL CHECK (amount_paise > 0 AND amount_paise <= ${MAX_BALANCE_PAISE}),
  created_at      TEXT NOT NULL,
  CHECK (from_account_id <> to_account_id)
) STRICT;

-- Every change to a balance is one row here, signed. balance == SUM(ledger) is the invariant the tests check.
CREATE TABLE ledger_entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id   TEXT NOT NULL REFERENCES accounts (id),
  kind         TEXT NOT NULL CHECK (kind IN ('deposit', 'transfer_in', 'transfer_out')),
  amount_paise INTEGER NOT NULL,
  transfer_id  TEXT REFERENCES transfers (id),
  created_at   TEXT NOT NULL,
  CHECK (
    (kind = 'deposit'      AND amount_paise > 0 AND transfer_id IS NULL) OR
    (kind = 'transfer_in'  AND amount_paise > 0 AND transfer_id IS NOT NULL) OR
    (kind = 'transfer_out' AND amount_paise < 0 AND transfer_id IS NOT NULL)
  )
) STRICT;
CREATE INDEX ledger_entries_by_account ON ledger_entries (account_id, id);
CREATE INDEX ledger_entries_by_transfer ON ledger_entries (transfer_id);

CREATE TRIGGER ledger_entries_no_update BEFORE UPDATE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
CREATE TRIGGER ledger_entries_no_delete BEFORE DELETE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
CREATE TRIGGER transfers_no_update BEFORE UPDATE ON transfers
BEGIN SELECT RAISE(ABORT, 'transfers is append-only'); END;
CREATE TRIGGER transfers_no_delete BEFORE DELETE ON transfers
BEGIN SELECT RAISE(ABORT, 'transfers is append-only'); END;

-- Remembers the answer to a request that carried an Idempotency-Key. Written in the SAME transaction as
-- the money movement, so "the effect happened" and "the key is recorded" can never disagree.
CREATE TABLE idempotency_keys (
  key         TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  status      INTEGER NOT NULL,
  response    TEXT NOT NULL,
  created_at  TEXT NOT NULL
) STRICT;
`;

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);

  // Per-connection settings. Each is a deliberate choice for a system that holds money:
  db.exec('PRAGMA journal_mode = WAL'); //   readers never block the writer, and vice versa
  db.exec('PRAGMA synchronous = FULL'); //   a committed transfer is fsynced; it survives a crash
  db.exec('PRAGMA foreign_keys = ON'); //    off by default in SQLite, and per connection
  db.exec('PRAGMA busy_timeout = 5000'); //  wait for another writer instead of failing at once

  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(`Database schema v${version} is newer than this code (v${SCHEMA_VERSION}); refusing to start`);
  }
  if (version === 0) {
    // One transaction so a crash mid-setup cannot leave half a schema behind.
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have created it while we waited for the lock.
      const again = db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (again.user_version === 0) {
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return db;
}

/**
 * Run `fn` in a write transaction. BEGIN IMMEDIATE takes the write lock up front, so the balance check
 * and the balance update happen under one lock: no other writer can slip in between "enough money?" and
 * "take the money". (A plain BEGIN would read first and upgrade later, which can fail with SQLITE_BUSY.)
 * `fn` must be synchronous: awaiting inside would hold the lock across the event loop.
 */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction is already gone (for example the connection failed); the original error matters.
    }
    throw error;
  }
}

/** True when the error is SQLite saying "another connection holds the write lock and the wait ran out". */
export function isBusyError(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && (code & 0xff) === 5; // SQLITE_BUSY, including extended codes
}
