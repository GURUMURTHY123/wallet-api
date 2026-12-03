import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assertInvariants, call, startApi } from './support/helpers.ts';
import type { Api } from './support/helpers.ts';

let api: Api;
before(async () => {
  api = await startApi();
});
after(() => api.stop());

const key = () => `key-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const account = async () => (await call(api, 'POST', '/accounts', { name: 'T' })).body.id as string;
const balance = async (id: string) => (await call(api, 'GET', `/accounts/${id}`)).body.balancePaise as number;
const idem = (k: string) => ({ 'idempotency-key': k });
const code = (r: { body: any }) => r.body?.error?.code;

describe('a deposit sent twice has the effect of one', () => {
  it('replays the original response, flags it, and does not deposit again', async () => {
    const id = await account();
    const k = key();
    const first = await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 500 }, idem(k));
    const second = await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 500 }, idem(k));

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.deepEqual(second.body, first.body, 'the very same response, including entryId and timestamp');
    assert.equal(first.headers.get('idempotent-replayed'), null);
    assert.equal(second.headers.get('idempotent-replayed'), 'true');
    assert.equal(await balance(id), 500);
  });

  it('without a key, two identical deposits are two deposits (that is the point of the key)', async () => {
    const id = await account();
    await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 500 });
    await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 500 });
    assert.equal(await balance(id), 1_000);
  });

  it('different keys are different requests', async () => {
    const id = await account();
    await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 500 }, idem(key()));
    await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 500 }, idem(key()));
    assert.equal(await balance(id), 1_000);
  });
});

describe('a transfer sent twice has the effect of one', () => {
  it('moves money once and returns the same transfer id', async () => {
    const a = await account();
    const b = await account();
    await call(api, 'POST', `/accounts/${a}/deposits`, { amountPaise: 1_000 });
    const k = key();
    const body = { fromAccountId: a, toAccountId: b, amountPaise: 400 };
    const first = await call(api, 'POST', '/transfers', body, idem(k));
    const second = await call(api, 'POST', '/transfers', body, idem(k));
    assert.equal(second.body.id, first.body.id);
    assert.equal(await balance(a), 600);
    assert.equal(await balance(b), 400);
    assertInvariants(api.db);
  });

  it('treats the same request with fields in another order and different whitespace as the same request', async () => {
    const a = await account();
    const b = await account();
    await call(api, 'POST', `/accounts/${a}/deposits`, { amountPaise: 1_000 });
    const k = key();
    const reordered = `{ "amountPaise": 400 ,\n "toAccountId": "${b}", "fromAccountId": "${a}" }`;
    await call(api, 'POST', '/transfers', { fromAccountId: a, toAccountId: b, amountPaise: 400 }, idem(k));
    const retry = await call(api, 'POST', '/transfers', reordered, { ...idem(k), 'content-type': 'application/json' });
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get('idempotent-replayed'), 'true');
    assert.equal(await balance(a), 600);
  });

  it('replays a REFUSAL too: a retry gets the same answer, not a surprise success after a later top-up', async () => {
    const a = await account();
    const b = await account();
    const k = key();
    const body = { fromAccountId: a, toAccountId: b, amountPaise: 100 };
    const first = await call(api, 'POST', '/transfers', body, idem(k));
    assert.equal(code(first), 'insufficient_funds');

    await call(api, 'POST', `/accounts/${a}/deposits`, { amountPaise: 1_000 }); // funds arrive afterwards

    const retry = await call(api, 'POST', '/transfers', body, idem(k));
    assert.equal(retry.status, 422);
    assert.equal(code(retry), 'insufficient_funds');
    assert.equal(retry.headers.get('idempotent-replayed'), 'true');
    assert.equal(await balance(a), 1_000, 'nothing moved');

    const fresh = await call(api, 'POST', '/transfers', body, idem(key())); // a NEW key is a new attempt
    assert.equal(fresh.status, 201);
  });
});

describe('misusing a key', () => {
  it('rejects the same key with a different amount (422) and applies nothing', async () => {
    const id = await account();
    const k = key();
    await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 100 }, idem(k));
    const reuse = await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 999 }, idem(k));
    assert.equal(reuse.status, 422);
    assert.equal(code(reuse), 'idempotency_key_mismatch');
    assert.equal(await balance(id), 100);
  });

  it('rejects the same key on a different account or a different endpoint', async () => {
    const one = await account();
    const two = await account();
    const k = key();
    await call(api, 'POST', `/accounts/${one}/deposits`, { amountPaise: 100 }, idem(k));
    assert.equal(code(await call(api, 'POST', `/accounts/${two}/deposits`, { amountPaise: 100 }, idem(k))), 'idempotency_key_mismatch');
    assert.equal(code(await call(api, 'POST', '/accounts', { name: 'x' }, idem(k))), 'idempotency_key_mismatch');
    assert.equal(await balance(two), 0);
  });

  it('rejects an invalid key (empty, spaces, too long, non-ASCII) with 400, before doing anything', async () => {
    const id = await account();
    for (const bad of ['', 'has space', 'x'.repeat(256), 'café', 'tab\there']) {
      const reply = await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 100 }, idem(bad));
      assert.equal(reply.status, 400, JSON.stringify(bad));
      assert.equal(code(reply), 'invalid_idempotency_key');
    }
    assert.equal(await balance(id), 0);
  });

  it('accepts a 255-character key and a UUID', async () => {
    const id = await account();
    assert.equal((await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 1 }, idem('k'.repeat(255)))).status, 201);
    assert.equal((await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 1 }, idem(crypto.randomUUID()))).status, 201);
  });

  it('does not record validation failures: the same key can be reused once the request is fixed', async () => {
    const id = await account();
    const k = key();
    assert.equal((await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: -5 }, idem(k))).status, 400);
    const fixed = await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 5 }, idem(k));
    assert.equal(fixed.status, 201);
    assert.equal(fixed.headers.get('idempotent-replayed'), null, 'the failed attempt left no record');
  });

  it('does not record a not-found: the key is free to use once the thing exists', async () => {
    const k = key();
    const ghost = '11111111-1111-4111-8111-111111111111';
    assert.equal((await call(api, 'POST', `/accounts/${ghost}/deposits`, { amountPaise: 5 }, idem(k))).status, 404);
    const rows = api.db.prepare('SELECT COUNT(*) AS n FROM idempotency_keys WHERE key = ?').get(k)!.n;
    assert.equal(rows, 0);
  });

  it('ignores the header on reads', async () => {
    const id = await account();
    assert.equal((await call(api, 'GET', `/accounts/${id}`, undefined, idem('with space'))).status, 200);
  });
});

describe('creating an account twice with one key', () => {
  it('returns the same account instead of creating a duplicate', async () => {
    const k = key();
    const before = api.db.prepare('SELECT COUNT(*) AS n FROM accounts').get()!.n as number;
    const first = await call(api, 'POST', '/accounts', { name: 'Asha' }, idem(k));
    const second = await call(api, 'POST', '/accounts', { name: 'Asha' }, idem(k));
    assert.equal(second.body.id, first.body.id);
    assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM accounts').get()!.n, before + 1);
  });
});

describe('the key and the money move together', () => {
  it('a refused transfer that failed midway (receiver at the ceiling) leaves no half-applied debit even when keyed', async () => {
    const rich = await account();
    const sender = await account();
    await call(api, 'POST', `/accounts/${rich}/deposits`, { amountPaise: 1_000_000_000_000_000 });
    await call(api, 'POST', `/accounts/${sender}/deposits`, { amountPaise: 100 });
    const k = key();

    const reply = await call(api, 'POST', '/transfers', { fromAccountId: sender, toAccountId: rich, amountPaise: 1 }, idem(k));

    assert.equal(code(reply), 'balance_limit_exceeded');
    assert.equal(await balance(sender), 100, 'the debit was rolled back to the savepoint');
    const replay = await call(api, 'POST', '/transfers', { fromAccountId: sender, toAccountId: rich, amountPaise: 1 }, idem(k));
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assertInvariants(api.db);
  });

  it('the recorded response is stored in the database, so it is what a replay returns', async () => {
    const id = await account();
    const k = key();
    const first = await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 7 }, idem(k));
    const stored = api.db.prepare('SELECT status, response FROM idempotency_keys WHERE key = ?').get(k)!;
    assert.equal(stored.status, 201);
    assert.deepEqual(JSON.parse(stored.response as string), first.body);
  });
});
