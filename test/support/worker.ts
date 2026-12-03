/**
 * Runs inside a worker thread with its OWN database connection to the same file. Several of these in
 * parallel are real concurrent writers: the situation a single-connection, single-thread test cannot create.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { isBusyError, openDatabase } from '../../src/db.ts';
import { Wallet } from '../../src/wallet.ts';

interface Job {
  dbPath: string;
  mode: 'random' | 'drain' | 'same-key' | 'ping-pong';
  accounts: string[];
  attempts: number;
  seed: number;
  maxAmount: number;
  amount?: number;
  key?: string;
  fingerprint?: string;
}

const job = workerData as Job;
const db = openDatabase(job.dbPath);
const wallet = new Wallet(db);

let seed = job.seed;
const next = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;

const result = { ok: 0, refused: 0, busy: 0, other: [] as string[], replayed: 0, statuses: [] as number[] };

function attempt(fn: () => { status: number; replayed: boolean }) {
  try {
    const outcome = fn();
    result.ok++;
    result.statuses.push(outcome.status);
    if (outcome.replayed) result.replayed++;
  } catch (error: any) {
    if (error?.code === 'insufficient_funds') result.refused++;
    else if (isBusyError(error)) result.busy++;
    else result.other.push(String(error?.code ?? error));
  }
}

for (let i = 0; i < job.attempts; i++) {
  if (job.mode === 'random') {
    const from = job.accounts[next(job.accounts.length)]!;
    const to = job.accounts[(job.accounts.indexOf(from) + 1 + next(job.accounts.length - 1)) % job.accounts.length]!;
    attempt(() => wallet.transfer(from, to, 1 + next(job.maxAmount)));
  } else if (job.mode === 'drain') {
    attempt(() => wallet.transfer(job.accounts[0]!, job.accounts[1]!, job.amount!));
  } else if (job.mode === 'ping-pong') {
    // Half the workers go A to B, half go B to A, the classic deadlock shape.
    const [a, b] = job.accounts as [string, string];
    const forward = job.seed % 2 === 0;
    attempt(() => wallet.transfer(forward ? a : b, forward ? b : a, 1 + next(job.maxAmount)));
  } else {
    attempt(() =>
      wallet.transfer(job.accounts[0]!, job.accounts[1]!, job.amount!, { key: job.key!, fingerprint: job.fingerprint! }),
    );
  }
}

db.close();
parentPort!.postMessage(result);
