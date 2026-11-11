import { acquireServiceLock } from '../../src/storage/lock.js';

const [dataDir, holdMsRaw] = process.argv.slice(2);
const holdMs = Number(holdMsRaw ?? '10000');

if (!dataDir) {
  console.error('usage: lock-holder.ts <dataDir> [holdMs]');
  process.exit(64);
}

try {
  const lock = acquireServiceLock(dataDir);
  console.log(JSON.stringify({ status: 'acquired', pid: process.pid }));
  setTimeout(() => {
    try {
      lock.release();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  }, holdMs);
} catch (error) {
  console.log(
    JSON.stringify({
      status: 'busy',
      error: error instanceof Error ? error.name : 'unknown'
    })
  );
  process.exit(2);
}
