import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const explicit = process.env.TEST_DATABASE_URL?.trim();
const testing = process.env.NODE_ENV === 'test' || process.env.USE_TEST_DATABASE === '1';
export const scratchDirectory = testing && !explicit ? mkdtempSync(join(tmpdir(), 'llm-relay-test-')) : null;
export const TEST_DATABASE_URL = explicit || (scratchDirectory ? `sqlite:${join(scratchDirectory, 'relay.db')}` : '');

export function isTrustedTestDatabaseUrl(databaseUrl: string): boolean {
  return Boolean(TEST_DATABASE_URL) && databaseUrl === TEST_DATABASE_URL;
}
