import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { AppError, notFound } from './errors.ts';
import { inTransaction } from './db.ts';
import { assertAmount, CURRENCY, MAX_BALANCE_PAISE } from './money.ts';

/** What an operation produced: the HTTP status and the JSON body to send. */
export interface Outcome {
  status: number;
  body: unknown;
}

export interface Executed extends Outcome {
  /** True when this is the stored answer to an earlier request with the same Idempotency-Key. */
  replayed: boolean;
}

export interface IdempotencyInput {
  key: string;
  /** Hash of method + path + canonical body, so reusing a key for a different request is detected. */
  fingerprint: string;
}

interface AccountRow {
  id: string;
  name: string;
  balance_paise: number;
  created_at: string;
}

interface EntryRow {
  id: number;
  kind: string;
  amount_paise: number;
  transfer_id: string | null;
  created_at: string;
}

const now = () => new Date().toISOString();

const accountView = (row: AccountRow) => ({
  id: row.id,
  name: row.name,
  balancePaise: row.balance_paise,
  currency: CURRENCY,
  createdAt: row.created_at,
});

/**
 * All the money rules live here, in one place, and every write goes through `execute` so it is atomic
 * and (optionally) idempotent. HTTP concerns (parsing, status mapping, headers) stay in http.ts.
 */
export class Wallet {
  readonly #db: DatabaseSync;
  readonly #sql: Record<string, StatementSync>;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#sql = {
      getAccount: db.prepare('SELECT id, name, balance_paise, created_at FROM accounts WHERE id = ?'),
      insertAccount: db.prepare('INSERT INTO accounts (id, name, balance_paise, created_at) VALUES (?, ?, 0, ?)'),
      // The guard IS the rule: the row is only touched if the money is there, in the same statement.
      debit: db.prepare('UPDATE accounts SET balance_paise = balance_paise - ?1 WHERE id = ?2 AND balance_paise >= ?1'),
      credit: db.prepare(
        `UPDATE accounts SET balance_paise = balance_paise + ?1 WHERE id = ?2 AND balance_paise <= ${MAX_BALANCE_PAISE} - ?1`,
      ),
      insertTransfer: db.prepare(
        'INSERT INTO transfers (id, from_account_id, to_account_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)',
      ),
      insertEntry: db.prepare(
        'INSERT INTO ledger_entries (account_id, kind, amount_paise, transfer_id, created_at) VALUES (?, ?, ?, ?, ?)',
      ),
      entries: db.prepare(
        `SELECT id, kind, amount_paise, transfer_id, created_at FROM ledger_entries
         WHERE account_id = ? AND id < ? ORDER BY id DESC LIMIT ?`,
      ),
      getKey: db.prepare('SELECT fingerprint, status, response FROM idempotency_keys WHERE key = ?'),
      insertKey: db.prepare(
        'INSERT INTO idempotency_keys (key, fingerprint, status, response, created_at) VALUES (?, ?, ?, ?, ?)',
      ),
    } as Record<string, StatementSync>;
  }

  // ---------------------------------------------------------------- reads (single statement, no lock)

  getAccount(id: string) {
    return accountView(this.#requireAccount(id));
  }

  /** Newest first. `before` is the id of the last entry already seen (exclusive). */
  listEntries(accountId: string, limit: number, before?: number) {
    this.#requireAccount(accountId);
    const rows = this.#sql.entries!.all(accountId, before ?? Number.MAX_SAFE_INTEGER, limit + 1) as unknown as EntryRow[];
    const page = rows.slice(0, limit);
    return {
      entries: page.map((row) => ({
        id: row.id,
        kind: row.kind,
        amountPaise: row.amount_paise,
        transferId: row.transfer_id,
        createdAt: row.created_at,
      })),
      nextBefore: rows.length > limit ? page[page.length - 1]!.id : null,
    };
  }

  // ---------------------------------------------------------------- writes

  createAccount(name: string, idem?: IdempotencyInput): Executed {
    return this.#execute(idem, () => {
      const id = randomUUID();
      this.#sql.insertAccount!.run(id, name, now());
      return { status: 201, body: accountView(this.#requireAccount(id)) };
    });
  }

  deposit(accountId: string, amountPaise: number, idem?: IdempotencyInput): Executed {
    assertAmount(amountPaise);
    return this.#execute(idem, () => {
      this.#requireAccount(accountId);
      this.#creditOrRefuse(accountId, amountPaise);
      const createdAt = now();
      const entry = this.#sql.insertEntry!.run(accountId, 'deposit', amountPaise, null, createdAt);
      return {
        status: 201,
        body: {
          entryId: Number(entry.lastInsertRowid),
          accountId,
          amountPaise,
          balancePaise: this.#requireAccount(accountId).balance_paise,
          createdAt,
        },
      };
    });
  }

  transfer(fromId: string, toId: string, amountPaise: number, idem?: IdempotencyInput): Executed {
    assertAmount(amountPaise);
    if (fromId === toId) {
      throw new AppError(422, 'same_account', 'fromAccountId and toAccountId must be different accounts');
    }
    return this.#execute(idem, () => {
      // Both accounts must exist before any money moves. "From" is reported first when both are missing.
      const from = this.#requireAccount(fromId);
      this.#requireAccount(toId);

      // Take the money first. If the balance is too low the UPDATE touches no row and nothing has changed.
      if (this.#sql.debit!.run(amountPaise, fromId).changes === 0) {
        throw new AppError(422, 'insufficient_funds', 'The source account does not have enough balance', {
          details: { requestedPaise: amountPaise, availablePaise: from.balance_paise },
          recordable: true,
        });
      }
      // Then give it. If this refuses (receiver would pass the ceiling) the whole transaction is undone,
      // including the debit above, so money can never be taken without being given.
      this.#creditOrRefuse(toId, amountPaise);

      const transferId = randomUUID();
      const createdAt = now();
      this.#sql.insertTransfer!.run(transferId, fromId, toId, amountPaise, createdAt);
      this.#sql.insertEntry!.run(fromId, 'transfer_out', -amountPaise, transferId, createdAt);
      this.#sql.insertEntry!.run(toId, 'transfer_in', amountPaise, transferId, createdAt);

      return {
        status: 201,
        body: {
          id: transferId,
          fromAccountId: fromId,
          toAccountId: toId,
          amountPaise,
          createdAt,
          from: { id: fromId, balancePaise: this.#requireAccount(fromId).balance_paise },
          to: { id: toId, balancePaise: this.#requireAccount(toId).balance_paise },
        },
      };
    });
  }

  // ---------------------------------------------------------------- internals

  #requireAccount(id: string): AccountRow {
    const row = this.#sql.getAccount!.get(id) as unknown as AccountRow | undefined;
    if (!row) throw notFound('account_not_found', `No account with id ${JSON.stringify(id)}`);
    return row;
  }

  #creditOrRefuse(accountId: string, amountPaise: number): void {
    if (this.#sql.credit!.run(amountPaise, accountId).changes === 0) {
      throw new AppError(422, 'balance_limit_exceeded', `A balance cannot exceed ${MAX_BALANCE_PAISE} paise`, {
        recordable: true,
      });
    }
  }

  /**
   * One transaction around one operation. With an idempotency key it also:
   *  1. returns the stored answer if the key was already used for the same request,
   *  2. rejects the key if it was used for a different request,
   *  3. otherwise runs the operation and stores the answer in the same transaction.
   * Because the lookup and the store sit inside BEGIN IMMEDIATE, two racing requests with one key are
   * serialised: the second waits for the first and then replays it. The effect happens once.
   */
  #execute(idem: IdempotencyInput | undefined, operation: () => Outcome): Executed {
    return inTransaction(this.#db, () => {
      if (idem) {
        const seen = this.#sql.getKey!.get(idem.key) as unknown as
          | { fingerprint: string; status: number; response: string }
          | undefined;
        if (seen) {
          if (seen.fingerprint !== idem.fingerprint) {
            throw new AppError(
              422,
              'idempotency_key_mismatch',
              'This Idempotency-Key was already used for a different request. Use a new key for a new request.',
            );
          }
          return { status: seen.status, body: JSON.parse(seen.response) as unknown, replayed: true };
        }
      }

      let outcome: Outcome;
      // A savepoint lets a recordable refusal undo its own partial writes (the debit, if the credit refused)
      // while the transaction still commits the idempotency record.
      this.#db.exec('SAVEPOINT operation');
      try {
        outcome = operation();
        this.#db.exec('RELEASE operation');
      } catch (error) {
        this.#db.exec('ROLLBACK TO operation');
        this.#db.exec('RELEASE operation');
        if (idem && error instanceof AppError && error.recordable) {
          outcome = { status: error.status, body: error.toBody() };
        } else {
          throw error;
        }
      }

      if (idem) {
        this.#sql.insertKey!.run(idem.key, idem.fingerprint, outcome.status, JSON.stringify(outcome.body), now());
      }
      return { ...outcome, replayed: false };
    });
  }
}
