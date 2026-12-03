# wallet-api

A small wallet service. Accounts hold a balance in **paise** (₹1 = 100 paise); money can be deposited and moved
between accounts; a balance can never go below zero; and money is never created or destroyed by a transfer.

- **Runs with one command.** `npm start` (Node 22.18+, tested on 24.18). No runtime dependencies and no `npm install`
  needed: it uses Node's built-in `node:sqlite` and runs the TypeScript directly.
- **Core:** create account, deposit, transfer, read balance, plus one test for a transfer that works and one for a
  transfer that is refused.
- **Stretches, all done:** idempotency keys, a test that runs transfers truly in parallel and shows no money appears
  or disappears, and data that survives a restart (and a `kill -9`).

```bash
npm start            # http://127.0.0.1:3000, data in ./data/wallet.db
npm test             # 126 tests, about 1 second
npm run typecheck    # needs `npm install` once (TypeScript is a dev-only dependency)
```

Settings (environment variables): `PORT` (default 3000, `0` picks a free one), `HOST` (default 127.0.0.1),
`DB_PATH` (default `./data/wallet.db`).

## Try it

```bash
H='content-type: application/json'
A=$(curl -s -X POST localhost:3000/accounts -H "$H" -d '{"name":"Asha"}')   # {"id":"…","balancePaise":0,…}
B=$(curl -s -X POST localhost:3000/accounts -H "$H" -d '{"name":"Ravi"}')
AID=$(echo "$A" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
BID=$(echo "$B" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')

curl -s -X POST localhost:3000/accounts/$AID/deposits -H "$H" -d '{"amountPaise":10000}'      # ₹100

curl -s -X POST localhost:3000/transfers -H "$H" -H 'Idempotency-Key: pay-001' \
  -d "{\"fromAccountId\":\"$AID\",\"toAccountId\":\"$BID\",\"amountPaise\":2500}"            # ₹25
# send the exact same request again: same response, header `Idempotent-Replayed: true`, money moves once

curl -s localhost:3000/accounts/$AID          # balancePaise: 7500
curl -s localhost:3000/accounts/$AID/entries  # the ledger: every paisa that moved, newest first
```

## API

| Method and path | What it does | Success |
|---|---|---|
| `POST /accounts` `{ "name": "Asha" }` | Create an account with a zero balance | 201 |
| `GET /accounts/:id` | Read the balance | 200 |
| `POST /accounts/:id/deposits` `{ "amountPaise": 5000 }` | Add money | 201 |
| `POST /transfers` `{ "fromAccountId", "toAccountId", "amountPaise" }` | Move money between two accounts | 201 |
| `GET /accounts/:id/entries?limit=50&before=<id>` | The account's ledger, newest first, paged | 200 |
| `GET /health` | Liveness | 200 |

All `POST`s accept an optional `Idempotency-Key` header. Every error is `{ "error": { "code", "message", "details"? } }`
and `code` is stable, so clients switch on it, not on the message.

| Status | Codes |
|---|---|
| 400 | `invalid_amount`, `amount_too_large`, `invalid_field`, `unknown_field`, `invalid_json`, `invalid_body`, `empty_body`, `invalid_idempotency_key`, `invalid_query_parameter`, `unknown_query_parameter` |
| 404 | `account_not_found`, `route_not_found` |
| 405 | `method_not_allowed` (with an `Allow` header) |
| 413 / 415 | `payload_too_large` / `unsupported_media_type` |
| 422 | `insufficient_funds`, `balance_limit_exceeded`, `same_account`, `idempotency_key_mismatch` |
| 500 / 503 | `internal_error` (opaque, quotes a request id) / `busy` (retry, with `Retry-After`) |

## How it works, and why

**Money is an integer number of paise.** Never a float (0.1 + 0.2 ≠ 0.3). Requests with `"100"`, `1.5`, `0`, a negative,
`null`, `1e999` or an integer past 2^53 are rejected. Balances are capped at 10^15 paise, below 2^53, so every
number the server handles is exact.

**A transfer is one transaction, and the balance check is part of the update.**
`UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?` touches a row only if the money is there, so
"is there enough?" and "take it" can't be separated by another writer. The credit follows in the same transaction; if
it is refused, the debit is undone with it. `BEGIN IMMEDIATE` takes the write lock first, so concurrent transfers queue
up instead of failing midway. There are no row locks to order, so no deadlock.

**The database is the last line of defence.** `CHECK (balance >= 0)`, a ceiling check, foreign keys, a
`from <> to` check, and sign rules on ledger entries. Ledger and transfer rows are append-only (triggers reject
`UPDATE` and `DELETE`). Even a bug in my code, or someone with a SQL prompt, can't make a balance negative.

**Every paisa is in a ledger.** Each deposit and transfer writes signed ledger entries; a transfer writes exactly two
that sum to zero. The tests assert after every scenario that `balance == SUM(ledger)` for each account, that total held
equals total deposited, and that no balance is negative. That is the "no money appears or disappears" check.

**Idempotency keys.** Send `Idempotency-Key: <unique string>` and a retry returns the *stored* response instead of acting
again. The key and the money movement commit in the same transaction, so "it happened" and "it's recorded" can't
disagree, even across a crash or when many requests race with the same key. A key reused for a *different* request (other
amount, account or endpoint) is rejected with 422. Field order and whitespace don't count as different. Refusals
(`insufficient_funds`) are stored too, so a retry gets the same answer rather than succeeding later; use a new key for a
new attempt. Validation errors and 404s are not stored (nothing was attempted), so a corrected request can reuse its key.

**Durability.** SQLite in WAL mode with `synchronous = FULL`: a 201 means the transaction is on disk. One test starts a real
server process, completes a transfer, `SIGKILL`s it, restarts it, and checks the balances and the idempotent replay.

## Tests

`npm test` runs 126 tests with Node's built-in runner, in about a second.

| File | Tests | What it proves |
|---|---|---|
| `test/wallet.test.ts` | 43 | The rules: the two required tests (transfer works, transfer refused), exact-balance and one-paisa-over, same account, missing accounts, every bad amount, overflow atomicity, database constraints, ledger paging |
| `test/http.test.ts` | 54 | The HTTP edges: routes and methods, malformed/oversized/non-object bodies, unknown fields, `__proto__`, amounts as raw JSON, names, status codes, no leaked internals |
| `test/idempotency.test.ts` | 16 | Retries, mismatched keys, replayed refusals, invalid keys, what is and isn't recorded |
| `test/concurrency.test.ts` | 7 | Real parallelism: worker threads with **separate connections** to one file race to double-spend, move money in opposite directions, and reuse one key; plus 200 simultaneous HTTP requests |
| `test/persistence.test.ts` | 6 | Reopen, schema version guard, `SIGKILL` then restart, clean `SIGTERM`, bad `PORT` |

**I checked that the tests can fail.** I broke the code on purpose in 11 ways (removed the balance guard, removed the
database `CHECK`, `BEGIN IMMEDIATE` → `BEGIN`, skipped the idempotency comparison, skipped the savepoint rollback,
removed the same-account and receiver-exists checks, removed the credit ceiling, allowed fractions, stopped rejecting
unknown fields, stopped storing keys). Every one made tests fail. Doing it also found a flaw in my own tests (three of
the breaks made the suite hang instead of fail, because a failed test skipped its cleanup), which I fixed.

The full list of edge cases, with how each is handled and where it is tested, is in **[docs/EDGE_CASES.md](docs/EDGE_CASES.md)**.

## Layout

```
src/money.ts       amounts and the ceiling
src/db.ts          schema, constraints, pragmas, transaction helper
src/wallet.ts      all the money rules (the part worth reading first)
src/validation.ts  request parsing, idempotency fingerprint
src/http.ts        routing, body limits, error mapping
src/server.ts      process entry: env, startup, graceful shutdown
test/              tests, plus test/support (helpers, worker thread)
```

## The one thing I'd change

**Authentication and ownership.** Today anyone who knows two account ids can move money between them. A real wallet
needs callers to authenticate and `fromAccountId` to be an account that caller owns. I left it out because the brief is
about money correctness, and a half-built auth scheme would look like security without being it.

## Not done, on purpose

- **No authentication or rate limiting** (above).
- **Idempotency keys are kept forever.** They need a TTL (for example 24 hours) and a cleanup job.
- **One node.** SQLite lets one machine serialise writers. Scaling out means Postgres, `SELECT … FOR UPDATE` taken in
  a fixed id order (to avoid deadlock), and the same ledger and idempotency design.
- **No account list, close/freeze, reversal or currency conversion.** One currency (INR); a mistaken transfer is fixed
  by a new compensating transfer, never an edit (the ledger is append-only).
- **Durability is tested against a killed process, not a power cut.** `synchronous = FULL` is the right setting for that,
  but I didn't pull any plugs.
- **Tested on Node 24.18 only**; `engines` says 22.18+ because that is when type-stripping and `node:sqlite` need no flags.

## How it was built

Built with an AI coding assistant (Claude Code), then checked by running everything above, including breaking the code
on purpose. *(Edit this section to describe your own involvement before you submit.)*
