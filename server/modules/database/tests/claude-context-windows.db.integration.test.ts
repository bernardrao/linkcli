import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { claudeContextWindowsDb } from '@/modules/database/repositories/claude-context-windows.db.js';

/**
 * The context window the Claude SDK reported is kept per session, so a
 * restarted server shows the real window instead of the 160K fallback; a
 * session that never reported one borrows the latest, preferring its model.
 */

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'context-windows-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('a reported window is kept per session and survives reopening the database', async () => {
  await withIsolatedDatabase(async () => {
    assert.equal(claudeContextWindowsDb.getForSession('s1'), null);
    assert.equal(claudeContextWindowsDb.getLatest(), null);
    claudeContextWindowsDb.remember('s1', 200_000, 'claude-sonnet-5-5');
    claudeContextWindowsDb.remember('s1', 1_000_000, null);
    closeConnection();
    await initializeDatabase();
    assert.equal(claudeContextWindowsDb.getForSession('s1'), 1_000_000);
  });
});

test('a session without a report borrows the latest window, of its own model when known', async () => {
  await withIsolatedDatabase(async () => {
    claudeContextWindowsDb.remember('a', 1_000_000, 'claude-opus-5-5');
    await new Promise((resolve) => setTimeout(resolve, 5));
    claudeContextWindowsDb.remember('b', 200_000, 'claude-haiku-5-5');
    assert.equal(claudeContextWindowsDb.getLatest('claude-opus-5-5'), 1_000_000);
    assert.equal(claudeContextWindowsDb.getLatest('opus'), 200_000);
    assert.equal(claudeContextWindowsDb.getLatest(), 200_000);
  });
});
