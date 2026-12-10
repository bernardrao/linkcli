import v8 from 'node:v8';

import { chatRunRegistry, getShellBufferStats } from '@/modules/websocket/index.js';

const MB = 1024 * 1024;

function toMegabytes(bytes: number): number {
  return Math.round((bytes / MB) * 10) / 10;
}

/**
 * Used by the system routes (GET /api/system/memory): a snapshot of where the
 * server's memory goes, in MB. Compare `heapUsedMb` with `rssMb` to tell live
 * JS objects from collectable garbage and native memory (`externalMb`,
 * `arrayBuffersMb` cover Buffers), and the buffer figures to see whether chat
 * replay or terminal output is what is held.
 */
export function readMemoryReport() {
  const usage = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  const chat = chatRunRegistry.getBufferStats();
  const shell = getShellBufferStats();
  return {
    uptimeSeconds: Math.round(process.uptime()),
    rssMb: toMegabytes(usage.rss),
    heapUsedMb: toMegabytes(usage.heapUsed),
    heapTotalMb: toMegabytes(usage.heapTotal),
    heapLimitMb: toMegabytes(heap.heap_size_limit),
    externalMb: toMegabytes(usage.external),
    arrayBuffersMb: toMegabytes(usage.arrayBuffers),
    chatReplay: {
      runs: chat.runs,
      runningRuns: chat.runningRuns,
      bufferedEvents: chat.bufferedEvents,
      bufferedMb: toMegabytes(chat.bufferedBytes),
      largestRunMb: toMegabytes(chat.largestRunBytes),
    },
    shellReplay: {
      ptySessions: shell.ptySessions,
      detachedPtySessions: shell.detachedPtySessions,
      bufferedMb: toMegabytes(shell.bufferedChars),
    },
  };
}
