// Only the test runner's private, disposable SQLite database is ours to remove.
// Never delete a caller-supplied TEST_DATABASE_URL or its journal files.
import { rmSync } from 'node:fs';
import { runMigrations } from '../src/db/migrate';
import { scratchDirectory } from '../src/db/test-database';

if (scratchDirectory) {
  process.once('exit', () => {
    try {
      rmSync(scratchDirectory, { recursive: true, force: true });
    } catch {
      console.warn('[test/setup] Could not remove temporary database', scratchDirectory);
    }
  });
}

const status = await runMigrations();
if (status.state === 'failed') throw new Error(`[test/setup] Database migration failed: ${status.error}`);
