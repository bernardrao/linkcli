import assert from 'node:assert/strict';
import test from 'node:test';

import { readMemoryReport } from '@/modules/system/system-memory.service.js';

test('the memory report covers process memory and both replay buffers, in MB', () => {
  const report = readMemoryReport();
  assert.ok(report.rssMb > 0);
  assert.ok(report.heapUsedMb > 0 && report.heapUsedMb <= report.heapTotalMb);
  assert.ok(report.heapLimitMb >= report.heapTotalMb);
  assert.equal(typeof report.chatReplay.bufferedMb, 'number');
  assert.equal(typeof report.chatReplay.runs, 'number');
  assert.equal(typeof report.shellReplay.ptySessions, 'number');
  assert.equal(typeof report.shellReplay.bufferedMb, 'number');
});
