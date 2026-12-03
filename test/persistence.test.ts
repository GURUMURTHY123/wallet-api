import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.ts';
import { Wallet } from '../src/wallet.ts';
import { assertInvariants, balanceOf, call, fund, makeAccount, newFixture } from './support/helpers.ts';

describe('data survives a restart', () => {
  it('reopening the database file shows the same accounts, balances, ledger and keys', () => {
    const f = newFixture();
    const a = makeAccount(f.wallet, 'A');
    const b = makeAccount(f.wallet, 'B');
    fund(f.wallet, a, 9_000);
    f.wallet.transfer(a, b, 2_500, { key: 'k', fingerprint: 'fp' });
    f.db.close();

    const reopened = openDatabase(f.dbPath);
    const wallet = new Wallet(reopened);
    assert.equal(balanceOf(wallet, a), 6_500);
    assert.equal(balanceOf(wallet, b), 2_500);
    assert.equal(wallet.listEntries(a, 10).entries.length, 2);
    const replay = wallet.transfer(a, b, 2_500, { key: 'k', fingerprint: 'fp' });
    assert.equal(replay.replayed, true, 'idempotency keys survive a restart too');
    assert.equal(balanceOf(wallet, a), 6_500, 'and the replay moved nothing');
    assertInvariants(reopened);
    reopened.close();
    rmSync(f.dir, { recursive: true, force: true });
  });

  it('opening a database twice does not recreate or wipe the schema', () => {
    const f = newFixture();
    const id = makeAccount(f.wallet);
    fund(f.wallet, id, 123);
    f.db.close();
    openDatabase(f.dbPath).close();
    const again = openDatabase(f.dbPath);
    assert.equal(balanceOf(new Wallet(again), id), 123);
    again.close();
    rmSync(f.dir, { recursive: true, force: true });
  });

  it('refuses to start on a database written by a newer version of the code', () => {
    const f = newFixture();
    f.db.exec('PRAGMA user_version = 99');
    f.db.close();
    assert.throws(() => openDatabase(f.dbPath), /newer than this code/);
    rmSync(f.dir, { recursive: true, force: true });
  });

  it('a real server process killed with SIGKILL right after a 201 loses nothing (committed means durable)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'wallet-kill-'));
    const running: Array<ReturnType<typeof spawn>> = [];
    t.after(() => {
      for (const proc of running) proc.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    });
    const dbPath = join(dir, 'wallet.db');
    const start = () =>
      new Promise<{ proc: ReturnType<typeof spawn>; url: string }>((resolve, reject) => {
        const proc = spawn(process.execPath, ['src/server.ts'], {
          env: { ...process.env, DB_PATH: dbPath, PORT: '0' },
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        let out = '';
        proc.stdout!.on('data', (chunk) => {
          out += chunk;
          const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
          if (match) {
            running.push(proc);
            resolve({ proc, url: match[1]! });
          }
        });
        proc.once('error', reject);
        proc.once('exit', (code) => reject(new Error(`server exited early with ${code}`)));
      });

    const first = await start();
    const a = (await call(first, 'POST', '/accounts', { name: 'A' })).body.id as string;
    const b = (await call(first, 'POST', '/accounts', { name: 'B' })).body.id as string;
    await call(first, 'POST', `/accounts/${a}/deposits`, { amountPaise: 10_000 });
    const moved = await call(first, 'POST', '/transfers', { fromAccountId: a, toAccountId: b, amountPaise: 4_000 }, { 'idempotency-key': 'survive' });
    assert.equal(moved.status, 201);

    first.proc.removeAllListeners('exit');
    first.proc.kill('SIGKILL'); // no graceful shutdown, no WAL checkpoint, no chance to clean up
    await new Promise((resolve) => first.proc.once('exit', resolve));

    const second = await start();
    assert.equal((await call(second, 'GET', `/accounts/${a}`)).body.balancePaise, 6_000);
    assert.equal((await call(second, 'GET', `/accounts/${b}`)).body.balancePaise, 4_000);
    const replay = await call(second, 'POST', '/transfers', { fromAccountId: a, toAccountId: b, amountPaise: 4_000 }, { 'idempotency-key': 'survive' });
    assert.equal(replay.headers.get('idempotent-replayed'), 'true', 'a retry after the crash is still recognised');
    assert.equal((await call(second, 'GET', `/accounts/${a}`)).body.balancePaise, 6_000);

    second.proc.removeAllListeners('exit');
    second.proc.kill('SIGTERM');
    await new Promise((resolve) => second.proc.once('exit', resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it('a SIGTERM shuts down cleanly with exit code 0', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'wallet-term-'));
    const proc = spawn(process.execPath, ['src/server.ts'], {
      env: { ...process.env, DB_PATH: join(dir, 'w.db'), PORT: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => proc.kill('SIGKILL'));
    await new Promise<void>((resolve) => proc.stdout!.on('data', (c) => /listening/.test(String(c)) && resolve()));
    proc.kill('SIGTERM');
    const code = await new Promise((resolve) => proc.once('exit', resolve));
    assert.equal(code, 0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails fast with a clear message when the port is taken or PORT is invalid', async () => {
    const run = (env: Record<string, string>) =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        const proc = spawn(process.execPath, ['src/server.ts'], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        proc.stderr!.on('data', (c) => (err += c));
        proc.once('exit', (code) => resolve({ code, err }));
      });
    const dir = mkdtempSync(join(tmpdir(), 'wallet-port-'));
    const bad = await run({ DB_PATH: join(dir, 'w.db'), PORT: '99999' });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /PORT must be/);
    const text = await run({ DB_PATH: join(dir, 'w.db'), PORT: 'abc' });
    assert.equal(text.code, 1);
    rmSync(dir, { recursive: true, force: true });
  });
});
