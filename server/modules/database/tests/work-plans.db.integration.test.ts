import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { workPlansDb } from '@/modules/database/repositories/work-plans.db.js';
import type { WorkPlan } from '@/shared/types.js';

/**
 * Approved work plans survive a restart; a session has at most one active plan
 * per project; runs are counted only while the plan is open, unexpired and
 * under its limit.
 */

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'work-plans-db-'));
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

const plan = (overrides: Partial<WorkPlan> = {}): WorkPlan => ({
  planId: 'p1',
  sessionId: 's1',
  projectPath: '/work/app',
  goal: 'Fix the parser',
  scope: ['src/parser.ts'],
  steps: [{ name: 'build', role: 'builder', run: 'make' }],
  baseCommit: 'a'.repeat(40),
  maxRuns: 2,
  runsUsed: 0,
  status: 'active',
  closeReason: null,
  createdAt: '2026-12-13T10:00:00.000Z',
  expiresAt: '2026-12-14T10:00:00.000Z',
  closedAt: null,
  ...overrides,
});

test('an approved plan is kept, survives reopening the database and counts its runs up to the limit', async () => {
  await withIsolatedDatabase(async () => {
    workPlansDb.insertActive(plan());
    closeConnection();
    await initializeDatabase();
    const active = workPlansDb.getActive('s1', '/work/app', '2026-12-13T11:00:00.000Z');
    assert.equal(active?.planId, 'p1');
    assert.deepEqual(active?.steps, [{ name: 'build', role: 'builder', run: 'make' }]);
    assert.deepEqual(active?.scope, ['src/parser.ts']);
    assert.equal(workPlansDb.useRun('p1', '2026-12-13T11:00:00.000Z'), true);
    assert.equal(workPlansDb.useRun('p1', '2026-12-13T11:00:00.000Z'), true);
    assert.equal(workPlansDb.useRun('p1', '2026-12-13T11:00:00.000Z'), false, 'the third run is over the limit');
    assert.equal(workPlansDb.get('p1')?.runsUsed, 2);
  });
});

test('an expired plan is not active and counts no runs; another session or project sees none', async () => {
  await withIsolatedDatabase(() => {
    workPlansDb.insertActive(plan());
    assert.equal(workPlansDb.getActive('s1', '/work/app', '2026-12-15T00:00:00.000Z'), null);
    assert.equal(workPlansDb.useRun('p1', '2026-12-15T00:00:00.000Z'), false);
    assert.equal(workPlansDb.getActive('s2', '/work/app', '2026-12-13T11:00:00.000Z'), null);
    assert.equal(workPlansDb.getActive('s1', '/work/other', '2026-12-13T11:00:00.000Z'), null);
  });
});

test('a new plan supersedes the open one; a closed plan stays closed', async () => {
  await withIsolatedDatabase(() => {
    workPlansDb.insertActive(plan());
    workPlansDb.insertActive(plan({ planId: 'p2', createdAt: '2026-12-13T12:00:00.000Z' }));
    assert.equal(workPlansDb.get('p1')?.status, 'closed');
    assert.equal(workPlansDb.get('p1')?.closeReason, 'superseded');
    assert.equal(workPlansDb.getActive('s1', '/work/app', '2026-12-13T13:00:00.000Z')?.planId, 'p2');
    assert.equal(workPlansDb.close('p2', 'approved', '2026-12-13T14:00:00.000Z'), true);
    assert.equal(workPlansDb.close('p2', 'approved', '2026-12-13T14:00:00.000Z'), false);
    assert.equal(workPlansDb.useRun('p2', '2026-12-13T14:30:00.000Z'), false);
    assert.equal(workPlansDb.getActive('s1', '/work/app', '2026-12-13T15:00:00.000Z'), null);
  });
});
