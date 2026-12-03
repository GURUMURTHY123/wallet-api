# Edge cases

Every case I could think of, what the service does, and where it is tested. `W` = `test/wallet.test.ts`,
`H` = `test/http.test.ts`, `I` = `test/idempotency.test.ts`, `C` = `test/concurrency.test.ts`,
`P` = `test/persistence.test.ts`. "DB" means the database itself enforces it, even if the code were wrong.

## 1. Amounts

| Case | Behaviour | Tested |
|---|---|---|
| Zero | 400 `invalid_amount` | W amounts, H amounts |
| Negative (a "transfer" that would pull money the other way) | 400 | W, H |
| Negative zero (`-0`) | 400 (it is `<= 0`) | W, H |
| Fraction (`1.5`, `0.0001`) | 400, no rounding ever | W, H |
| String (`"100"`), `null`, missing, boolean, array, object | 400, and the message says what type it got | W, H |
| `NaN`, `Infinity` | 400 | W |
| `1e999` (JSON parses it to `Infinity`) | 400 | H |
| `9007199254740993` (JSON silently rounds it to a different number) | 400: not a safe integer, so a *wrong* amount is never accepted | H |
| `2^53` and `1e21` | 400 | W, H |
| One more than the ceiling | 400 `amount_too_large` | W |
| `100.0` or `1e3` | Accepted as 100 and 1000: JSON has one number type, so they are the same number | H |
| One paisa (the smallest amount) | Accepted | W |
| Rupees-vs-paise confusion | Field and column names say `Paise` everywhere; the response is `balancePaise` | design |

## 2. Balances

| Case | Behaviour | Tested |
|---|---|---|
| Transfer of exactly the balance (leaves 0) | Allowed: zero is not below zero | W |
| One paisa more than the balance | 422 `insufficient_funds`, nothing changes | W |
| Transfer from an empty account | 422 | W |
| Spending money that was just received | Allowed straight away (A to B to C) | W |
| Refusal contents | `details` has `requestedPaise` and `availablePaise` | W, H |
| Deposit or incoming transfer that would pass the ceiling (10^15 paise) | 422 `balance_limit_exceeded`; balance unchanged. The ceiling is under 2^53 so arithmetic stays exact | W, H |
| Transfer where the **receiver** is at the ceiling | Refused, and the **sender is not debited** (the debit is rolled back) | W, I |
| Negative balance by any other route (a bug, direct SQL) | DB `CHECK (balance_paise >= 0)` rejects it | W (DB) |
| Balance and ledger disagree | Asserted after every scenario: `balance == SUM(ledger)` per account | all |
| Total money held ≠ total deposited | Asserted after every scenario | all |

## 3. Accounts and ids

| Case | Behaviour | Tested |
|---|---|---|
| New account | Balance 0, currency INR, server-generated UUID | W |
| Unknown id (read, deposit, either end of a transfer) | 404 `account_not_found` | W, H |
| **Receiver missing** | 404, and the sender is **not** debited | W |
| Malformed id (`abc`, `%00`, `..%2f`, `1' OR '1'='1`) | Same 404 as an unknown id: no format probing, never reaches SQL as text | H |
| Uppercased id | A different string, so it is unknown (404), not a silent alias | H |
| Name: trimmed; empty, blank, missing, non-string, over 100 chars | 400 (the 100-char name is accepted) | H |
| Name with newline, NUL, escape code or U+2028 | 400, so logs and terminals are not corrupted | H |
| Non-ASCII names (Telugu, emoji) | Accepted | H |
| Two accounts with the same name | Allowed: the id is the identity | H |
| A name that looks like SQL | Stored as plain text (parameterised queries) | H |
| Closing, freezing or deleting accounts | Out of scope. There is no delete, so a ledger can never point at nothing (DB foreign keys) | W (DB) |

## 4. Transfers

| Case | Behaviour | Tested |
|---|---|---|
| From an account to itself | 422 `same_account` (also a DB `CHECK`) | W, H |
| Missing or non-string `fromAccountId` / `toAccountId` | 400 | H |
| Both accounts missing | 404 naming the sender first | design (each missing end is tested alone) |
| Refused transfer | No ledger rows, no transfer row, balances untouched | W |
| Accepted transfer | Exactly two ledger entries that net to zero; one transfer row | W, C |
| Money in transit | Impossible: debit, credit and records are one transaction | W, C |
| Attempt to edit a balance directly | `PUT`/`PATCH` on an account are 405; unknown fields (`balancePaise`) are 400 | H |
| History tampering | Triggers make `ledger_entries` and `transfers` append-only; a mistake is fixed by a new transfer | W (DB) |

## 5. Concurrency

| Case | Behaviour | Tested |
|---|---|---|
| **Double spend**: 12 parallel writers race to spend one 1000-paise balance in 100-paise steps | Exactly 10 succeed, 110 are refused, final balances 0 and 1000 | C |
| Many parallel random transfers between 6 accounts | Total money unchanged; every attempt applied or refused; one transfer row per success; books balance | C |
| A to B and B to A at once (deadlock shape) | All complete; no hang, no lock-ordering needed | C |
| A reader during writes | Never sees half a transfer (total constant) | C |
| 200 simultaneous HTTP requests against 100 paise | Exactly 100 succeed | C |
| Lock contention | `busy_timeout` makes writers wait; if the wait ever runs out the answer is 503 with `Retry-After`, never a corrupted state | design; no test hit the timeout |
| Deferred transaction (the classic bug) | `BEGIN IMMEDIATE`; my mutation check showed tests fail with plain `BEGIN` | mutation |

The workers are separate threads with **separate database connections**, so these are genuine concurrent writers.
A single connection in a single thread would serialise everything and prove nothing.

## 6. Idempotency

| Case | Behaviour | Tested |
|---|---|---|
| Same key, same request, twice | One effect; second response identical with `Idempotent-Replayed: true` | I |
| No key, same request twice | Two effects (that is what the key is for) | I |
| Different keys | Different requests | I |
| Same key, different amount / account / endpoint | 422 `idempotency_key_mismatch`, nothing applied | I |
| Same request with fields reordered or extra whitespace | Treated as the same request | I |
| Retry of a **refused** transfer after funds arrive | Same refusal, not a surprise success. A new key is a new attempt | I |
| Refusal that failed midway (receiver at ceiling) with a key | The partial debit is rolled back to a savepoint; the refusal is still recorded | I |
| 50 simultaneous requests, one key (HTTP) | One effect, 50 identical answers | C |
| 8 connections racing with one key | Applied once; 39 of 40 calls were replays | C |
| Validation error with a key | Not recorded: the same key works once the request is fixed | I |
| 404 with a key | Not recorded | I |
| Empty, spaced, over-255, non-ASCII, tab-containing key | 400 `invalid_idempotency_key` before anything runs | I |
| 255-character key, a UUID | Accepted | I |
| Header sent on a read | Ignored | I |
| Account creation retried | Returns the same account, no duplicate | I |
| Crash between "money moved" and "key stored" | Impossible: both are in one transaction | P |
| Key survives a restart | Yes, it is in the database | P |
| Keys grow forever | Known gap (needs a TTL) | README |

## 7. HTTP and protocol

| Case | Behaviour | Tested |
|---|---|---|
| Unknown route | 404 JSON `route_not_found` | H |
| Wrong method | 405 JSON with `Allow` | H |
| Trailing slash, different case | 404 (no guessing) | H |
| Query string on routes that take none | Ignored; cannot change what is read | H |
| Missing / wrong `Content-Type` | 415 | H |
| `application/json; charset=utf-8` | Accepted | H |
| Malformed JSON | 400, no echo of the input, no stack trace | H |
| Empty or whitespace-only body | 400 `empty_body` | H |
| Valid JSON that is not an object (`null`, `[]`, `5`, `"x"`, `true`) | 400 `invalid_body` | H |
| Body over 16 KiB (declared length) | 413 | H |
| Body over 16 KiB (chunked, no length) | 413 | H |
| Request after a 413 on the same client | Works (the connection is closed, not left confused) | H |
| Unknown field (`amout`) | 400 `unknown_field`: a typo is an error, not "amount missing" | H |
| Extra field alongside valid ones | 400 | H |
| `__proto__` / `constructor` keys | 400; `Object.prototype` is not polluted | H |
| Repeated key in JSON | Last value wins, as every JSON parser does | H |
| Pagination: limit 0, 101, -1, `abc`, `1.5`, empty; `before` 0 or `x`; unknown or repeated parameter | 400 | H |
| Pagination at an exact page boundary | `nextBefore` is `null` (no phantom empty page) | W |
| Ledger of a missing account | 404 | H |
| Unexpected failure (database gone) | Opaque 500 with a request id; nothing about SQLite or file paths | H |
| Caching of balances | `Cache-Control: no-store` | H |
| Error shape | Always `{ error: { code, message } }` | H |

## 8. Persistence and operations

| Case | Behaviour | Tested |
|---|---|---|
| Restart | Accounts, balances, ledger and idempotency keys all come back | P |
| `kill -9` straight after a 201 | Nothing lost (`synchronous = FULL`); retry still recognised | P |
| `SIGTERM` | Stops accepting, finishes in-flight requests, closes the DB, exit 0 | P |
| Port taken / `PORT=abc` / `PORT=99999` | Fails fast with a clear message, exit 1 | P |
| Opening an existing database again | Schema is not recreated or wiped | P |
| Database written by a newer version | Refuses to start | P |
| Two processes creating the schema at the same moment | Created inside a locked transaction; the second sees it exists | design |
| Foreign keys | Turned on for every connection (SQLite defaults to off) | W (DB) |

## 9. Considered and deliberately not handled

| Case | Why |
|---|---|
| Authentication, ownership of accounts, rate limiting | Out of scope for the brief; named as "the one thing I'd change" in the README |
| Idempotency-key expiry | Needs a retention policy; documented |
| Multi-currency, fees, reversals, account closing | Not asked for |
| Power loss mid-write | Tested with `SIGKILL`, not a power cut |
| Multi-node deployment | SQLite is single-machine; the README says what changes with Postgres |
| Clock changes | Timestamps are for humans; ordering is by the ledger's own increasing id, not by time |
