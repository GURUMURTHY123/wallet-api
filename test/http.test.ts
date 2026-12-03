import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, describe, it, mock } from 'node:test';
import { MAX_BODY_BYTES } from '../src/http.ts';
import { assertInvariants, call, startApi } from './support/helpers.ts';
import type { Api } from './support/helpers.ts';

let api: Api;
before(async () => {
  api = await startApi();
});
after(() => api.stop());

const json = { 'content-type': 'application/json' };
const newAccount = async (name = 'T') => (await call(api, 'POST', '/accounts', { name })).body.id as string;
const funded = async (paise: number) => {
  const id = await newAccount();
  await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: paise });
  return id;
};
const balance = async (id: string) => (await call(api, 'GET', `/accounts/${id}`)).body.balancePaise as number;
const errorCode = (reply: { body: any }) => reply.body?.error?.code;

describe('the whole flow over HTTP', () => {
  it('create, deposit, transfer, read balance, read ledger', async () => {
    const a = await newAccount('Asha');
    const b = await newAccount('Ravi');
    assert.equal((await call(api, 'POST', `/accounts/${a}/deposits`, { amountPaise: 10_000 })).status, 201);

    const moved = await call(api, 'POST', '/transfers', { fromAccountId: a, toAccountId: b, amountPaise: 2_500 });
    assert.equal(moved.status, 201);
    assert.equal(moved.body.from.balancePaise, 7_500);
    assert.equal(moved.body.to.balancePaise, 2_500);

    assert.equal(await balance(a), 7_500);
    assert.equal(await balance(b), 2_500);
    const ledger = await call(api, 'GET', `/accounts/${a}/entries`);
    assert.deepEqual(ledger.body.entries.map((e: any) => e.kind), ['transfer_out', 'deposit']);
  });

  it('answers a refused transfer with 422 and a code a client can act on', async () => {
    const a = await funded(100);
    const b = await newAccount();
    const refused = await call(api, 'POST', '/transfers', { fromAccountId: a, toAccountId: b, amountPaise: 101 });
    assert.equal(refused.status, 422);
    assert.equal(errorCode(refused), 'insufficient_funds');
    assert.deepEqual(refused.body.error.details, { requestedPaise: 101, availablePaise: 100 });
    assert.equal(await balance(a), 100);
  });

  it('serves a health check', async () => {
    assert.deepEqual((await call(api, 'GET', '/health')).body, { status: 'ok' });
  });
});

describe('routing', () => {
  it('404s an unknown route with a JSON error, not an HTML page', async () => {
    const reply = await call(api, 'GET', '/nope');
    assert.equal(reply.status, 404);
    assert.equal(errorCode(reply), 'route_not_found');
    assert.match(reply.headers.get('content-type') ?? '', /application\/json/);
  });

  it('405s the wrong method and says which methods are allowed', async () => {
    const id = await newAccount();
    const reply = await call(api, 'DELETE', `/accounts/${id}`);
    assert.equal(reply.status, 405);
    assert.equal(reply.headers.get('allow'), 'GET');
    assert.equal((await call(api, 'GET', '/transfers')).headers.get('allow'), 'POST');
  });

  it('there is no way to edit a balance directly: PUT and PATCH on an account are 405', async () => {
    const id = await funded(100);
    assert.equal((await call(api, 'PUT', `/accounts/${id}`, { balancePaise: 999_999 })).status, 405);
    assert.equal((await call(api, 'PATCH', `/accounts/${id}`, { balancePaise: 999_999 })).status, 405);
    assert.equal(await balance(id), 100);
  });

  it('treats a malformed account id as not found (same answer as an unknown one)', async () => {
    for (const id of ['abc', '123', 'not-a-uuid', '%00', '..%2f..%2fetc', "1'%20OR%20'1'='1"]) {
      const reply = await call(api, 'GET', `/accounts/${id}`);
      assert.equal(reply.status, 404, id);
      assert.equal(errorCode(reply), 'account_not_found', id);
    }
  });

  it('treats a well-formed id that does not exist as 404', async () => {
    assert.equal((await call(api, 'GET', '/accounts/11111111-1111-4111-8111-111111111111')).status, 404);
  });

  it('does not match a trailing slash or a different case as another route', async () => {
    assert.equal((await call(api, 'GET', '/accounts/')).status, 404);
    assert.equal((await call(api, 'GET', '/Health')).status, 404);
  });

  it('ignores a query string on routes that take none, and never lets it change what is read', async () => {
    const id = await funded(5);
    assert.equal((await call(api, 'GET', `/accounts/${id}?balancePaise=999`)).body.balancePaise, 5);
  });
});

describe('request bodies', () => {
  it('rejects a POST with no Content-Type: 415', async () => {
    const reply = await fetch(`${api.url}/accounts`, { method: 'POST', body: '{"name":"x"}' });
    assert.equal(reply.status, 415);
  });

  it('rejects a form or text Content-Type: 415', async () => {
    const reply = await call(api, 'POST', '/accounts', '{"name":"x"}', { 'content-type': 'text/plain' });
    assert.equal(reply.status, 415);
    assert.equal(errorCode(reply), 'unsupported_media_type');
  });

  it('accepts application/json with a charset parameter', async () => {
    const reply = await call(api, 'POST', '/accounts', '{"name":"x"}', { 'content-type': 'application/json; charset=utf-8' });
    assert.equal(reply.status, 201);
  });

  it('rejects malformed JSON with 400 and does not echo the input or a stack trace', async () => {
    const reply = await call(api, 'POST', '/accounts', '{"name": ', json);
    assert.equal(reply.status, 400);
    assert.equal(errorCode(reply), 'invalid_json');
    assert.doesNotMatch(JSON.stringify(reply.body), /at .*\.ts|SyntaxError|node_modules/);
  });

  it('rejects an empty body and a whitespace-only body', async () => {
    assert.equal(errorCode(await call(api, 'POST', '/accounts', '', json)), 'empty_body');
    assert.equal(errorCode(await call(api, 'POST', '/accounts', '   \n', json)), 'empty_body');
  });

  it('rejects a body that is valid JSON but not an object: null, array, number, string, boolean', async () => {
    for (const raw of ['null', '[]', '[{"name":"x"}]', '5', '"x"', 'true']) {
      const reply = await call(api, 'POST', '/accounts', raw, json);
      assert.equal(reply.status, 400, raw);
      assert.equal(errorCode(reply), 'invalid_body', raw);
    }
  });

  it('rejects a body over the size limit with 413, whether declared or not', async () => {
    const huge = JSON.stringify({ name: 'x'.repeat(MAX_BODY_BYTES + 10) });
    const reply = await call(api, 'POST', '/accounts', huge, json);
    assert.equal(reply.status, 413);
    assert.equal(errorCode(reply), 'payload_too_large');
  });

  it('rejects an oversized CHUNKED body (no Content-Length to check up front) with 413', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        `${api.url}/accounts`,
        { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.write('{"name":"');
      for (let i = 0; i < 20; i++) req.write('x'.repeat(2_000));
      req.end('"}');
    });
    assert.equal(status, 413);
  });

  it('still works after a 413 (the connection is not left in a broken state)', async () => {
    await call(api, 'POST', '/accounts', JSON.stringify({ name: 'x'.repeat(MAX_BODY_BYTES + 10) }), json);
    assert.equal((await call(api, 'POST', '/accounts', { name: 'after' })).status, 201);
  });

  it('rejects unknown fields so a typo is an error rather than a missing amount', async () => {
    const id = await funded(10);
    const reply = await call(api, 'POST', `/accounts/${id}/deposits`, { amout: 100 });
    assert.equal(reply.status, 400);
    assert.equal(errorCode(reply), 'unknown_field');
    assert.equal(await balance(id), 10);
  });

  it('rejects an extra field alongside valid ones (nobody smuggles in a balance or an id)', async () => {
    const reply = await call(api, 'POST', '/accounts', { name: 'x', balancePaise: 1_000_000 });
    assert.equal(reply.status, 400);
    assert.equal(errorCode(reply), 'unknown_field');
  });

  it('is not fooled by a __proto__ or constructor key in the body', async () => {
    for (const raw of ['{"name":"x","__proto__":{"admin":true}}', '{"name":"x","constructor":{"prototype":{}}}']) {
      const reply = await call(api, 'POST', '/accounts', raw, json);
      assert.equal(reply.status, 400, raw);
    }
    assert.equal(({} as any).admin, undefined, 'Object.prototype was not polluted');
  });

  it('takes the last value when a key is repeated, as JSON parsers do, and never an unsafe mix', async () => {
    const id = await funded(0);
    const reply = await call(api, 'POST', `/accounts/${id}/deposits`, '{"amountPaise": -5, "amountPaise": 7}', json);
    assert.equal(reply.status, 201);
    assert.equal(await balance(id), 7);
  });
});

describe('amounts over HTTP', () => {
  const bad: Array<[string, string]> = [
    ['a string', '"100"'],
    ['a fraction', '1.5'],
    ['zero', '0'],
    ['negative zero', '-0'],
    ['negative', '-100'],
    ['null', 'null'],
    ['true', 'true'],
    ['an array', '[100]'],
    ['an object', '{"v":1}'],
    ['exponent overflow (1e999 parses to Infinity)', '1e999'],
    ['an integer past 2^53, silently rounded by JSON.parse', '9007199254740993'],
    ['a huge exponent number', '1e21'],
  ];
  for (const [label, literal] of bad) {
    it(`rejects ${label} with 400`, async () => {
      const id = await funded(1_000);
      const reply = await call(api, 'POST', `/accounts/${id}/deposits`, `{"amountPaise": ${literal}}`, json);
      assert.equal(reply.status, 400);
      assert.match(errorCode(reply), /^(invalid_amount|amount_too_large)$/);
      assert.equal(await balance(id), 1_000);
    });
  }

  it('rejects a missing amount', async () => {
    const id = await newAccount();
    assert.equal(errorCode(await call(api, 'POST', `/accounts/${id}/deposits`, {})), 'invalid_amount');
  });

  it('accepts a whole number written as 100.0 or 1e3, since JSON has only one number type', async () => {
    const id = await newAccount();
    await call(api, 'POST', `/accounts/${id}/deposits`, '{"amountPaise": 100.0}', json);
    await call(api, 'POST', `/accounts/${id}/deposits`, '{"amountPaise": 1e3}', json);
    assert.equal(await balance(id), 1_100);
  });

  it('refuses a deposit over the ceiling with 422 and leaves the balance alone', async () => {
    const id = await newAccount();
    await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 1_000_000_000_000_000 });
    const reply = await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: 1 });
    assert.equal(reply.status, 422);
    assert.equal(errorCode(reply), 'balance_limit_exceeded');
    assert.equal(await balance(id), 1_000_000_000_000_000);
  });
});

describe('transfer requests', () => {
  it('rejects a missing, non-string or empty account id with 400', async () => {
    const a = await funded(10);
    for (const body of [
      { toAccountId: a, amountPaise: 1 },
      { fromAccountId: a, amountPaise: 1 },
      { fromAccountId: 5, toAccountId: a, amountPaise: 1 },
      { fromAccountId: null, toAccountId: a, amountPaise: 1 },
    ]) {
      const reply = await call(api, 'POST', '/transfers', body);
      assert.equal(reply.status, 400, JSON.stringify(body));
    }
  });

  it('answers 404 for an unknown or malformed account id in the body (nothing is moved)', async () => {
    const a = await funded(10);
    for (const other of ['11111111-1111-4111-8111-111111111111', 'garbage', '']) {
      const reply = await call(api, 'POST', '/transfers', { fromAccountId: a, toAccountId: other, amountPaise: 1 });
      assert.equal(reply.status, 404, other);
    }
    assert.equal(await balance(a), 10);
  });

  it('refuses a transfer to the same account with 422', async () => {
    const a = await funded(10);
    const reply = await call(api, 'POST', '/transfers', { fromAccountId: a, toAccountId: a, amountPaise: 1 });
    assert.equal(reply.status, 422);
    assert.equal(errorCode(reply), 'same_account');
  });

  it('treats an uppercased id as a different, unknown id (no silent aliasing)', async () => {
    const a = await funded(10);
    const b = await newAccount();
    const reply = await call(api, 'POST', '/transfers', { fromAccountId: a.toUpperCase(), toAccountId: b, amountPaise: 1 });
    assert.equal(reply.status, 404, 'an uppercased id is a different string and must not silently match');
    assert.equal(await balance(a), 10);
  });
});

describe('account names', () => {
  it('trims surrounding spaces', async () => {
    assert.equal((await call(api, 'POST', '/accounts', { name: '  Asha  ' })).body.name, 'Asha');
  });

  it('accepts non-ASCII names (Telugu, emoji)', async () => {
    assert.equal((await call(api, 'POST', '/accounts', { name: 'గురుమూర్తి 🚀' })).body.name, 'గురుమూర్తి 🚀');
  });

  it('rejects empty, blank, missing, non-string and over-long names', async () => {
    for (const name of ['', '   ', undefined, 7, null, 'x'.repeat(101)]) {
      assert.equal((await call(api, 'POST', '/accounts', name === undefined ? {} : { name })).status, 400, String(name));
    }
    assert.equal((await call(api, 'POST', '/accounts', { name: 'x'.repeat(100) })).status, 201);
  });

  it('rejects control characters (newline, NUL, escape) that would corrupt logs and terminals', async () => {
    for (const name of ['a\nb', 'a\u0000b', 'a\u001b[31mred', 'a b']) {
      assert.equal((await call(api, 'POST', '/accounts', { name })).status, 400, JSON.stringify(name));
    }
  });

  it('allows two accounts with the same name (the id is the identity, not the name)', async () => {
    const one = await call(api, 'POST', '/accounts', { name: 'Same' });
    const two = await call(api, 'POST', '/accounts', { name: 'Same' });
    assert.notEqual(one.body.id, two.body.id);
  });

  it('stores a name that looks like SQL as plain text', async () => {
    const reply = await call(api, 'POST', '/accounts', { name: "Robert'); DROP TABLE accounts;--" });
    assert.equal(reply.status, 201);
    assert.equal((await call(api, 'GET', `/accounts/${reply.body.id}`)).body.name, "Robert'); DROP TABLE accounts;--");
  });
});

describe('the ledger endpoint', () => {
  it('pages, and rejects a bad limit or cursor, an unknown parameter and a repeated one', async () => {
    const id = await newAccount();
    for (let i = 1; i <= 5; i++) await call(api, 'POST', `/accounts/${id}/deposits`, { amountPaise: i });
    const page = await call(api, 'GET', `/accounts/${id}/entries?limit=2`);
    assert.deepEqual(page.body.entries.map((e: any) => e.amountPaise), [5, 4]);
    const next = await call(api, 'GET', `/accounts/${id}/entries?limit=2&before=${page.body.nextBefore}`);
    assert.deepEqual(next.body.entries.map((e: any) => e.amountPaise), [3, 2]);

    for (const query of ['limit=0', 'limit=101', 'limit=-1', 'limit=abc', 'limit=1.5', 'before=0', 'before=x', 'limit=', 'foo=1', 'limit=1&limit=2']) {
      assert.equal((await call(api, 'GET', `/accounts/${id}/entries?${query}`)).status, 400, query);
    }
  });

  it('404s the ledger of an account that does not exist', async () => {
    assert.equal((await call(api, 'GET', '/accounts/11111111-1111-4111-8111-111111111111/entries')).status, 404);
  });
});

describe('response hygiene', () => {
  it('marks responses as uncacheable JSON with a request id', async () => {
    const reply = await call(api, 'GET', '/health');
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
    assert.match(reply.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
  });

  it('every error has the same shape: { error: { code, message } }', async () => {
    const replies = [
      await call(api, 'GET', '/nope'),
      await call(api, 'POST', '/accounts', '{', json),
      await call(api, 'GET', '/accounts/xyz'),
    ];
    for (const reply of replies) {
      assert.equal(typeof reply.body.error.code, 'string');
      assert.equal(typeof reply.body.error.message, 'string');
    }
  });

  it('reports a store failure as an opaque 500 with a request id, and nothing about the internals', async (t) => {
    const quiet = mock.method(console, 'error', () => {}); // the server logs the real error; keep test output clean
    const broken = await startApi();
    t.after(() => {
      quiet.mock.restore();
      return broken.stop();
    });
    broken.db.close(); // simulate the database going away
    const reply = await call(broken, 'GET', '/accounts/11111111-1111-4111-8111-111111111111');
    assert.equal(reply.status, 500);
    assert.equal(errorCode(reply), 'internal_error');
    assert.match(reply.body.error.message, /request id/);
    assert.doesNotMatch(JSON.stringify(reply.body), /sqlite|database is not open|\.ts/i);
  });
});

describe('after all of the above', () => {
  it('the books still balance', () => {
    assertInvariants(api.db);
  });
});
