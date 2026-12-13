import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { createChannelRouter } from '@/modules/channel/channel.routes.js';
import { createChannelService } from '@/modules/channel/channel.service.js';
import { channelEventsDb, closeConnection, initializeDatabase } from '@/modules/database/index.js';

const quietLogger = { warn: () => undefined, error: () => undefined };

async function withDatabase(run: () => Promise<void> | void): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'channel-events-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    await run();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

function makeService(overrides: Partial<Parameters<typeof createChannelService>[0]> = {}) {
  return createChannelService({
    store: channelEventsDb,
    nodeName: 'la25',
    maxBodyBytes: 64 * 1024,
    retentionDays: 180,
    logger: quietLogger,
    ...overrides,
  });
}

test('seq counts per channel, survives a reconnect, and reads resume after a seq', async () => {
  await withDatabase(async () => {
    const service = makeService();
    const first = service.append({ channel: 's1', fromNode: '', fromRole: 'architect', kind: 'job.requested', correlationId: 'j1', body: { command: 'make' } });
    service.append({ channel: 's2', fromNode: 'r', fromRole: 'system', kind: 'job.started' });
    service.append({ channel: 's1', fromNode: 'r', fromRole: 'system', kind: 'job.started', correlationId: 'j1' });
    assert.equal(first?.seq, 1);
    assert.equal(first?.fromNode, 'la25', 'an empty node name is stamped with this machine');

    // A restart: a new connection to the same file continues the numbering.
    closeConnection();
    await initializeDatabase();
    const third = makeService().append({ channel: 's1', fromNode: 'r', fromRole: 'system', kind: 'job.finished', correlationId: 'j1', body: { status: 'succeeded' } });
    assert.equal(third?.seq, 3);

    assert.deepEqual(service.read('s1').map((event) => [event.seq, event.kind]), [[1, 'job.requested'], [2, 'job.started'], [3, 'job.finished']]);
    assert.deepEqual(service.read('s1', { afterSeq: 1 }).map((event) => event.seq), [2, 3]);
    assert.deepEqual(service.read('s1', { limit: 2 }).map((event) => event.seq), [2, 3], 'without afterSeq: the newest, oldest first');
    assert.deepEqual(service.read('s1')[0].body, { command: 'make' });
    assert.equal(service.findLatest('s1', (event) => event.correlationId === 'j1')?.kind, 'job.finished');
  });
});

test('listeners hear every append; a big body has its strings cut', async () => {
  await withDatabase(() => {
    const service = makeService({ maxBodyBytes: 4096 });
    const heard: string[] = [];
    service.onEvent((event) => heard.push(event.kind));
    const event = service.append({ channel: 's', fromNode: '', fromRole: 'system', kind: 'job.finished', body: { outputTail: 'x'.repeat(10_000) } });
    assert.deepEqual(heard, ['job.finished']);
    assert.equal(event?.body.truncated, true);
    assert.ok(String(event?.body.outputTail).length <= 2001);
  });
});

test('a failed write is logged and returns null instead of throwing', () => {
  const errors: unknown[] = [];
  const service = createChannelService({
    store: { append: () => { throw new Error('disk full'); }, listAfter: () => [], listLatest: () => [], deleteOlderThan: () => 0, listUnclosed: () => [] },
    nodeName: 'n',
    maxBodyBytes: 1024,
    retentionDays: 1,
    logger: { warn: () => undefined, error: (...args: unknown[]) => { errors.push(args); } },
  });
  assert.equal(service.append({ channel: 's', fromNode: '', fromRole: 'system', kind: 'k' }), null);
  assert.equal(errors.length, 1);
});

test('requests with no answer or cancellation after them are listed as unclosed', async () => {
  await withDatabase(() => {
    const service = makeService();
    const add = (channel: string, kind: string, correlationId: string) => service.append({ channel, fromNode: '', fromRole: 'system', kind, correlationId });
    add('s1', 'input.requested', 'r1');
    add('s1', 'input.answered', 'r1');
    add('s1', 'input.requested', 'r2');
    add('s2', 'input.requested', 'r3');
    add('s2', 'input.cancelled', 'r3');
    add('s2', 'input.requested', 'r4');
    // The same correlation id in another channel does not close it.
    add('s3', 'input.answered', 'r4');
    const open = service.listUnclosed('input.requested', ['input.answered', 'input.cancelled']);
    assert.deepEqual(open.map((event) => [event.channel, event.correlationId]), [['s1', 'r2'], ['s2', 'r4']]);
  });
});

test('pruning deletes events older than the retention period', async () => {
  await withDatabase(() => {
    let now = new Date('2026-01-01T00:00:00Z');
    const service = makeService({ retentionDays: 30, now: () => now });
    service.append({ channel: 's', fromNode: '', fromRole: 'system', kind: 'old' });
    now = new Date('2026-03-01T00:00:00Z');
    service.append({ channel: 's', fromNode: '', fromRole: 'system', kind: 'new' });
    assert.equal(service.pruneExpired(), 1);
    assert.deepEqual(service.read('s').map((event) => event.kind), ['new']);
    // The next append still continues after the highest seq left.
    assert.equal(service.append({ channel: 's', fromNode: '', fromRole: 'system', kind: 'next' })?.seq, 3);
  });
});

test('GET /:channel/events validates its query and returns events', async () => {
  await withDatabase(async () => {
    const service = makeService();
    service.append({ channel: 'abc', fromNode: '', fromRole: 'system', kind: 'one' });
    service.append({ channel: 'abc', fromNode: '', fromRole: 'system', kind: 'two' });
    const app = express();
    app.use('/api/channels', createChannelRouter(service));
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/channels`;
      const ok = await fetch(`${base}/abc/events?afterSeq=1`);
      assert.equal(ok.status, 200);
      const { events } = await ok.json() as { events: Array<{ kind: string }> };
      assert.deepEqual(events.map((event) => event.kind), ['two']);
      assert.equal((await fetch(`${base}/abc/events?afterSeq=-1`)).status, 400);
      assert.equal((await fetch(`${base}/${encodeURIComponent('a b')}/events`)).status, 400);
    } finally {
      server.close();
    }
  });
});
