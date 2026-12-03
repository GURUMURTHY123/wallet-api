import { resolve } from 'node:path';
import { openDatabase } from './db.ts';
import { createServer } from './http.ts';
import { Wallet } from './wallet.ts';

const dbPath = process.env.DB_PATH ?? resolve('data', 'wallet.db');
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`PORT must be a whole number from 0 to 65535, got ${JSON.stringify(process.env.PORT)}`);
  process.exit(1);
}

const db = openDatabase(dbPath);
const server = createServer(new Wallet(db), { log: (line) => console.log(line) });

// Stop accepting connections, let in-flight requests finish, then close the database cleanly (checkpoints the WAL).
let stopping = false;
function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref(); // never hang forever on a stuck connection
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use` : error);
  process.exit(1);
});
server.listen(port, host, () => {
  const address = server.address();
  const actual = typeof address === 'object' && address ? address.port : port;
  console.log(`wallet-api listening on http://${host}:${actual} (database: ${dbPath})`);
});
