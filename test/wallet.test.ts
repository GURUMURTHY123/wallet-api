import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MAX_BALANCE_PAISE } from '../src/money.ts';
import {
  assertInvariants,
  assertRefused,
  balanceOf,
  fund,
  makeAccount,
  newFixture,
} from './support/helpers.ts';
import type { Fixture } from './support/helpers.ts';

let f: Fixture;
beforeEach(() => {
  f = newFixture();
});
afterEach(() => f.cleanup());

describe('the core', () => {
  it('creates an account that starts at zero', () => {
    const created = f.wallet.createAccount('Asha');
    assert.equal(created.status, 201);
    assert.deepEqual({ ...(created.body as object), id: undefined, createdAt: undefined }, {
      id: undefined,
      name: 'Asha',
      balancePaise: 0,
      currency: 'INR',
      createdAt: undefined,
    });
  });

  it('deposits into an account and reads the balance back', () => {
    const id = makeAccount(f.wallet);
    const deposit = f.wallet.deposit(id, 5_000);
    assert.equal(deposit.status, 201);
    assert.equal((deposit.body as any).balancePaise, 5_000);
    f.wallet.deposit(id, 250);
    assert.equal(balanceOf(f.wallet, id), 5_250);
    assertInvariants(f.db);
  });

  // The two tests the brief asks for.
  it('TRANSFER THAT WORKS: moves exactly the amount, creates no money, and leaves a balanced record', () => {
    const a = makeAccount(f.wallet, 'A');
    const b = makeAccount(f.wallet, 'B');
    fund(f.wallet, a, 10_000);

    const result = f.wallet.transfer(a, b, 3_000);

    assert.equal(result.status, 201);
    assert.equal(balanceOf(f.wallet, a), 7_000);
    assert.equal(balanceOf(f.wallet, b), 3_000);
    assert.equal(balanceOf(f.wallet, a) + balanceOf(f.wallet, b), 10_000, 'money is conserved');
    const entries = f.db.prepare('SELECT kind, amount_paise FROM ledger_entries WHERE transfer_id IS NOT NULL ORDER BY id').all();
    assert.deepEqual(entries.map((e) => [e.kind, e.amount_paise]), [['transfer_out', -3_000], ['transfer_in', 3_000]]);
    assertInvariants(f.db);
  });

  it('TRANSFER THAT IS REFUSED: insufficient funds changes nothing at all', () => {
    const a = makeAccount(f.wallet, 'A');
    const b = makeAccount(f.wallet, 'B');
    fund(f.wallet, a, 1_000);
    const ledgerBefore = f.db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get()!.n;

    assertRefused(() => f.wallet.transfer(a, b, 1_001), 422, 'insufficient_funds');

    assert.equal(balanceOf(f.wallet, a), 1_000, 'sender untouched');
    assert.equal(balanceOf(f.wallet, b), 0, 'receiver untouched');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get()!.n, ledgerBefore, 'no ledger rows');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM transfers').get()!.n, 0, 'no transfer row');
    assertInvariants(f.db);
  });
});

describe('balance boundaries', () => {
  it('allows a transfer of the exact balance, leaving zero (zero is not below zero)', () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    fund(f.wallet, a, 777);
    f.wallet.transfer(a, b, 777);
    assert.equal(balanceOf(f.wallet, a), 0);
    assert.equal(balanceOf(f.wallet, b), 777);
  });

  it('refuses one paisa more than the balance', () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    fund(f.wallet, a, 777);
    assertRefused(() => f.wallet.transfer(a, b, 778), 422, 'insufficient_funds');
  });

  it('refuses any transfer from an empty account', () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    assertRefused(() => f.wallet.transfer(a, b, 1), 422, 'insufficient_funds');
  });

  it('refuses a second transfer once the first has used the balance', () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    fund(f.wallet, a, 100);
    f.wallet.transfer(a, b, 100);
    assertRefused(() => f.wallet.transfer(a, b, 1), 422, 'insufficient_funds');
    assertInvariants(f.db);
  });

  it('reports what was asked for and what was available in the refusal', () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    fund(f.wallet, a, 40);
    try {
      f.wallet.transfer(a, b, 90);
      assert.fail('should have been refused');
    } catch (error: any) {
      assert.deepEqual(error.details, { requestedPaise: 90, availablePaise: 40 });
    }
  });

  it('lets money received be spent straight away (a chain A to B to C)', () => {
    const [a, b, c] = [makeAccount(f.wallet), makeAccount(f.wallet), makeAccount(f.wallet)] as [string, string, string];
    fund(f.wallet, a, 500);
    f.wallet.transfer(a, b, 500);
    f.wallet.transfer(b, c, 500);
    assert.deepEqual([a, b, c].map((id) => balanceOf(f.wallet, id)), [0, 0, 500]);
    assertInvariants(f.db);
  });

  it('keeps the books balanced across many mixed transfers, accepted and refused', () => {
    const ids = Array.from({ length: 5 }, () => makeAccount(f.wallet));
    ids.forEach((id) => fund(f.wallet, id, 1_000));
    let seed = 42;
    const next = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let i = 0; i < 500; i++) {
      const from = ids[next(5)]!;
      const to = ids[(ids.indexOf(from) + 1 + next(4)) % 5]!;
      try {
        f.wallet.transfer(from, to, 1 + next(1_500));
      } catch (error: any) {
        assert.equal(error.code, 'insufficient_funds');
      }
    }
    assertInvariants(f.db);
    assert.equal(ids.reduce((sum, id) => sum + balanceOf(f.wallet, id), 0), 5_000);
  });
});

describe('who can be on each end of a transfer', () => {
  it('refuses a transfer from an account to itself', () => {
    const a = makeAccount(f.wallet);
    fund(f.wallet, a, 100);
    assertRefused(() => f.wallet.transfer(a, a, 10), 422, 'same_account');
    assert.equal(balanceOf(f.wallet, a), 100);
  });

  it('answers 404 when the sender does not exist, and moves nothing', () => {
    const b = makeAccount(f.wallet);
    assertRefused(() => f.wallet.transfer('00000000-0000-4000-8000-000000000000', b, 10), 404, 'account_not_found');
    assert.equal(balanceOf(f.wallet, b), 0);
  });

  it('answers 404 when the receiver does not exist, and the sender is NOT debited', () => {
    const a = makeAccount(f.wallet);
    fund(f.wallet, a, 100);
    assertRefused(() => f.wallet.transfer(a, '00000000-0000-4000-8000-000000000000', 10), 404, 'account_not_found');
    assert.equal(balanceOf(f.wallet, a), 100, 'a missing receiver must not cost the sender money');
    assertInvariants(f.db);
  });

  it('answers 404 for a missing account on deposit and on read', () => {
    assertRefused(() => f.wallet.deposit('00000000-0000-4000-8000-000000000000', 10), 404, 'account_not_found');
    assertRefused(() => f.wallet.getAccount('00000000-0000-4000-8000-000000000000'), 404, 'account_not_found');
  });
});

describe('amounts', () => {
  const bad: Array<[string, unknown]> = [
    ['zero', 0],
    ['negative', -1],
    ['a fraction', 1.5],
    ['a tiny fraction', 0.0001],
    ['a numeric string', '100'],
    ['null', null],
    ['undefined', undefined],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a boolean', true],
    ['an array', [100]],
    ['an object', { amount: 100 }],
    ['2^53 (past exact integers)', 2 ** 53],
    ['one more than the maximum', MAX_BALANCE_PAISE + 1],
    ['negative zero', -0],
  ];

  for (const [label, value] of bad) {
    it(`rejects ${label} as a deposit and as a transfer, without touching any balance`, () => {
      const a = makeAccount(f.wallet);
      const b = makeAccount(f.wallet);
      fund(f.wallet, a, 1_000);
      assert.throws(() => f.wallet.deposit(a, value as number), (e: any) => e.status === 400);
      assert.throws(() => f.wallet.transfer(a, b, value as number), (e: any) => e.status === 400);
      assert.equal(balanceOf(f.wallet, a), 1_000);
      assert.equal(balanceOf(f.wallet, b), 0);
      assertInvariants(f.db);
    });
  }

  it('accepts one paisa, the smallest amount that exists', () => {
    const a = makeAccount(f.wallet);
    f.wallet.deposit(a, 1);
    assert.equal(balanceOf(f.wallet, a), 1);
  });

  it('refuses a deposit that would take a balance past the ceiling, and leaves it as it was', () => {
    const a = makeAccount(f.wallet);
    f.wallet.deposit(a, MAX_BALANCE_PAISE);
    assertRefused(() => f.wallet.deposit(a, 1), 422, 'balance_limit_exceeded');
    assert.equal(balanceOf(f.wallet, a), MAX_BALANCE_PAISE);
    assertInvariants(f.db);
  });

  it('refuses a transfer that would overflow the receiver, and the sender is NOT debited (atomicity)', () => {
    const rich = makeAccount(f.wallet, 'rich');
    const sender = makeAccount(f.wallet, 'sender');
    f.wallet.deposit(rich, MAX_BALANCE_PAISE);
    fund(f.wallet, sender, 100);

    assertRefused(() => f.wallet.transfer(sender, rich, 1), 422, 'balance_limit_exceeded');

    assert.equal(balanceOf(f.wallet, sender), 100, 'the debit must have been undone');
    assert.equal(balanceOf(f.wallet, rich), MAX_BALANCE_PAISE);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM transfers').get()!.n, 0);
    assertInvariants(f.db);
  });

  it('keeps exact integer arithmetic at the ceiling (no float rounding)', () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    f.wallet.deposit(a, MAX_BALANCE_PAISE);
    f.wallet.transfer(a, b, MAX_BALANCE_PAISE - 1);
    assert.equal(balanceOf(f.wallet, a), 1);
    assert.equal(balanceOf(f.wallet, b), MAX_BALANCE_PAISE - 1);
    assertInvariants(f.db);
  });
});

describe('the database refuses what the code should never attempt (defence in depth)', () => {
  it('rejects a negative balance even from a direct UPDATE', () => {
    const a = makeAccount(f.wallet);
    assert.throws(() => f.db.exec(`UPDATE accounts SET balance_paise = -1 WHERE id = '${a}'`), /CHECK constraint/);
  });

  it('rejects a balance over the ceiling', () => {
    const a = makeAccount(f.wallet);
    assert.throws(
      () => f.db.exec(`UPDATE accounts SET balance_paise = ${MAX_BALANCE_PAISE + 1} WHERE id = '${a}'`),
      /CHECK constraint/,
    );
  });

  it('rejects a transfer from an account to itself', () => {
    const a = makeAccount(f.wallet);
    assert.throws(
      () => f.db.exec(`INSERT INTO transfers VALUES ('t', '${a}', '${a}', 5, 'now')`),
      /CHECK constraint/,
    );
  });

  it('rejects a ledger entry pointing at an account that does not exist (foreign keys are on)', () => {
    assert.throws(
      () => f.db.exec(`INSERT INTO ledger_entries (account_id, kind, amount_paise, created_at) VALUES ('ghost', 'deposit', 5, 'now')`),
      /FOREIGN KEY constraint/,
    );
  });

  it('rejects an entry whose sign contradicts its kind', () => {
    const a = makeAccount(f.wallet);
    assert.throws(
      () => f.db.exec(`INSERT INTO ledger_entries (account_id, kind, amount_paise, created_at) VALUES ('${a}', 'deposit', -5, 'now')`),
      /CHECK constraint/,
    );
  });

  it('makes the ledger append-only: no rewriting or deleting history', () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    fund(f.wallet, a, 100);
    f.wallet.transfer(a, b, 40); // the triggers fire per row, so there must be rows to protect
    assert.throws(() => f.db.exec('UPDATE ledger_entries SET amount_paise = 999'), /append-only/);
    assert.throws(() => f.db.exec('DELETE FROM ledger_entries'), /append-only/);
    assert.throws(() => f.db.exec('UPDATE transfers SET amount_paise = 1'), /append-only/);
    assert.throws(() => f.db.exec('DELETE FROM transfers'), /append-only/);
    assertInvariants(f.db);
  });
});

describe('reading the ledger', () => {
  it('lists entries newest first and pages with a cursor, with no gaps or repeats', () => {
    const a = makeAccount(f.wallet);
    for (let i = 1; i <= 7; i++) f.wallet.deposit(a, i);
    const first = f.wallet.listEntries(a, 3);
    assert.deepEqual(first.entries.map((e) => e.amountPaise), [7, 6, 5]);
    assert.notEqual(first.nextBefore, null);
    const second = f.wallet.listEntries(a, 3, first.nextBefore!);
    assert.deepEqual(second.entries.map((e) => e.amountPaise), [4, 3, 2]);
    const third = f.wallet.listEntries(a, 3, second.nextBefore!);
    assert.deepEqual(third.entries.map((e) => e.amountPaise), [1]);
    assert.equal(third.nextBefore, null);
  });

  it('returns an empty list for a new account, and a null cursor at an exact page boundary', () => {
    const a = makeAccount(f.wallet);
    assert.deepEqual(f.wallet.listEntries(a, 5), { entries: [], nextBefore: null });
    f.wallet.deposit(a, 1);
    f.wallet.deposit(a, 2);
    assert.equal(f.wallet.listEntries(a, 2).nextBefore, null, 'exactly one full page is not "more"');
  });

  it("only shows an account's own entries", () => {
    const a = makeAccount(f.wallet);
    const b = makeAccount(f.wallet);
    fund(f.wallet, a, 100);
    f.wallet.transfer(a, b, 40);
    assert.deepEqual(f.wallet.listEntries(b, 10).entries.map((e) => e.kind), ['transfer_in']);
    assert.deepEqual(f.wallet.listEntries(a, 10).entries.map((e) => e.kind), ['transfer_out', 'deposit']);
  });
});
