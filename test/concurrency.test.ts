import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { assertInvariants, balanceOf, call, fund, makeAccount, newFixture, startApi } from './support/helpers.ts';
import type { Fixture } from './support/helpers.ts';

interface WorkerResult {
  ok: number;
  refused: number;
  busy: number;
  other: string[];
  replayed: number;
  statuses: number[];
}

const workerUrl = new URL('./support/worker.ts', import.meta.url);

function runWorkers(count: number, data: (index: number) => Record<string, unknown>): Promise<WorkerResult[]> {
  return Promise.all(
    Array.from({ length: count }, (_, index) =>
      new Promise<WorkerResult>((resolve, reject) => {
        const worker = new Worker(workerUrl, { workerData: data(index) });
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => code !== 0 && reject(new Error(`worker exited with ${code}`)));
      }),
    ),
  );
}

const sum = (results: WorkerResult[], field: 'ok' | 'refused' | 'busy' | 'replayed') =>
  results.reduce((total, r) => total + r[field], 0);

let f: Fixture;
beforeEach(() => {
  f = newFixture();
});
afterEach(() => f.cleanup());

describe('concurrent writers (separate threads, separate connections, one database file)', () => {
  it('DOUBLE SPEND: 12 writers race to spend one balance; exactly balance/amount succeed, the rest are refused', async () => {
    const a = makeAccount(f.wallet, 'A');
    const b = makeAccount(f.wallet, 'B');
    fund(f.wallet, a, 1_000); // enough for exactly 10 transfers of 100

    const results = await runWorkers(12, (i) => ({
      dbPath: f.dbPath, mode: 'drain', accounts: [a, b], attempts: 10, seed: i + 1, maxAmount: 0, amount: 100,
    }));

    assert.equal(sum(results, 'ok'), 10, 'exactly ten transfers fit in 1000 paise');
    assert.equal(sum(results, 'refused'), 110, 'the other 110 attempts were refused');
    assert.equal(sum(results, 'busy'), 0, 'no request failed on lock contention');
    assert.deepEqual(results.flatMap((r) => r.other), []);
    assert.equal(balanceOf(f.wallet, a), 0);
    assert.equal(balanceOf(f.wallet, b), 1_000);
    assertInvariants(f.db);
  });

  it('CONSERVATION: 8 writers do 250 random transfers each between 6 accounts; no money appears or disappears', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => makeAccount(f.wallet, `acct${i}`));
    ids.forEach((id) => fund(f.wallet, id, 5_000));
    const totalBefore = 30_000;

    const results = await runWorkers(8, (i) => ({
      dbPath: f.dbPath, mode: 'random', accounts: ids, attempts: 250, seed: 1000 + i, maxAmount: 3_000,
    }));

    assert.equal(sum(results, 'ok') + sum(results, 'refused'), 8 * 250, 'every attempt was either applied or refused');
    assert.ok(sum(results, 'ok') > 0 && sum(results, 'refused') > 0, 'the run exercised both outcomes');
    assert.equal(sum(results, 'busy'), 0);
    assert.deepEqual(results.flatMap((r) => r.other), []);
    assert.equal(ids.reduce((total, id) => total + balanceOf(f.wallet, id), 0), totalBefore);
    for (const id of ids) assert.ok(balanceOf(f.wallet, id) >= 0);
    const transferRows = f.db.prepare('SELECT COUNT(*) AS n FROM transfers').get()!.n;
    assert.equal(transferRows, sum(results, 'ok'), 'one transfer row per accepted transfer, none for refused ones');
    assertInvariants(f.db);
  });

  it('OPPOSITE DIRECTIONS: A to B and B to A at the same time (the deadlock shape) all complete', async () => {
    const a = makeAccount(f.wallet, 'A');
    const b = makeAccount(f.wallet, 'B');
    fund(f.wallet, a, 10_000);
    fund(f.wallet, b, 10_000);

    const results = await runWorkers(8, (i) => ({
      dbPath: f.dbPath, mode: 'ping-pong', accounts: [a, b], attempts: 200, seed: i, maxAmount: 500,
    }));

    assert.equal(sum(results, 'ok') + sum(results, 'refused'), 8 * 200, 'nothing hung and nothing was dropped');
    assert.equal(sum(results, 'busy'), 0);
    assert.deepEqual(results.flatMap((r) => r.other), []);
    assert.equal(balanceOf(f.wallet, a) + balanceOf(f.wallet, b), 20_000);
    assertInvariants(f.db);
  });

  it('reads stay consistent while writers run (a read never sees a half-finished transfer)', async () => {
    const ids = [makeAccount(f.wallet), makeAccount(f.wallet)] as [string, string];
    ids.forEach((id) => fund(f.wallet, id, 5_000));

    const writers = runWorkers(4, (i) => ({
      dbPath: f.dbPath, mode: 'ping-pong', accounts: ids, attempts: 300, seed: i, maxAmount: 400,
    }));
    // Read BOTH balances in one snapshot, on this connection, over and over while the writers run.
    let reads = 0;
    const reader = (async () => {
      for (let i = 0; i < 300; i++) {
        const [row] = f.db.prepare('SELECT SUM(balance_paise) AS total FROM accounts').all();
        assert.equal(row!.total, 10_000, 'the total must never be seen mid-transfer');
        reads++;
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    await Promise.all([writers, reader]);
    assert.equal(reads, 300);
    assertInvariants(f.db);
  });

  it('IDEMPOTENCY ACROSS CONNECTIONS: 8 writers send the same keyed transfer; it is applied exactly once', async () => {
    const a = makeAccount(f.wallet, 'A');
    const b = makeAccount(f.wallet, 'B');
    fund(f.wallet, a, 10_000);

    const results = await runWorkers(8, (i) => ({
      dbPath: f.dbPath, mode: 'same-key', accounts: [a, b], attempts: 5, seed: i, maxAmount: 0, amount: 1_000,
      key: 'one-key-for-all', fingerprint: 'identical-request',
    }));

    assert.equal(sum(results, 'ok'), 40, 'every one of the 40 calls got an answer');
    assert.equal(sum(results, 'replayed'), 39, 'exactly one actually ran; the other 39 were replays');
    assert.equal(balanceOf(f.wallet, a), 9_000);
    assert.equal(balanceOf(f.wallet, b), 1_000);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM transfers').get()!.n, 1);
    assertInvariants(f.db);
  });
});

describe('concurrent requests through the HTTP server', () => {
  it('200 simultaneous transfers against 100 paise of balance: exactly 100 of 1-paisa succeed', async (t) => {
    const api = await startApi();
    t.after(() => api.stop());
    const a = makeAccount(api.wallet, 'A');
    const b = makeAccount(api.wallet, 'B');
    fund(api.wallet, a, 100);

    const replies = await Promise.all(
      Array.from({ length: 200 }, () => call(api, 'POST', '/transfers', { fromAccountId: a, toAccountId: b, amountPaise: 1 })),
    );

    assert.equal(replies.filter((r) => r.status === 201).length, 100);
    assert.equal(replies.filter((r) => r.status === 422 && r.body.error.code === 'insufficient_funds').length, 100);
    assert.equal(balanceOf(api.wallet, a), 0);
    assert.equal(balanceOf(api.wallet, b), 100);
    assertInvariants(api.db);
  });

  it('50 simultaneous requests with ONE idempotency key: one effect, 50 identical answers', async (t) => {
    const api = await startApi();
    t.after(() => api.stop());
    const a = makeAccount(api.wallet, 'A');
    const b = makeAccount(api.wallet, 'B');
    fund(api.wallet, a, 1_000);

    const replies = await Promise.all(
      Array.from({ length: 50 }, () =>
        call(api, 'POST', '/transfers', { fromAccountId: a, toAccountId: b, amountPaise: 300 }, { 'idempotency-key': 'same' }),
      ),
    );

    assert.ok(replies.every((r) => r.status === 201));
    assert.equal(new Set(replies.map((r) => r.body.id)).size, 1, 'every caller got the same transfer id');
    assert.equal(replies.filter((r) => r.headers.get('idempotent-replayed') === 'true').length, 49);
    assert.equal(balanceOf(api.wallet, a), 700);
    assert.equal(balanceOf(api.wallet, b), 300);
  });
});
