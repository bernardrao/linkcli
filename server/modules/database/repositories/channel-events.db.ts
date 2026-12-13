import { getConnection } from '@/modules/database/connection.js';
import type { ChannelEvent, ChannelEventStore, ChannelRole } from '@/shared/types.js';

type EventRow = {
  channel: string;
  seq: number;
  id: string;
  ts: string;
  from_node: string;
  from_role: string;
  kind: string;
  correlation_id: string | null;
  body: string;
};

function toEvent(row: EventRow): ChannelEvent {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // A row written by hand or cut off: show it with an empty body rather than fail the whole read.
  }
  return {
    id: row.id,
    channel: row.channel,
    seq: row.seq,
    ts: row.ts,
    fromNode: row.from_node,
    fromRole: row.from_role as ChannelRole,
    kind: row.kind,
    correlationId: row.correlation_id,
    body,
  };
}

/** The Channel module keeps every channel's append-only event log here. */
export const channelEventsDb: ChannelEventStore = {
  append(event) {
    const db = getConnection();
    const body = JSON.stringify(event.body ?? {});
    // One statement picks the next seq and inserts, so two writers can never share a number.
    const row = db
      .prepare(`
        INSERT INTO channel_events (channel, seq, id, ts, from_node, from_role, kind, correlation_id, body)
        VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM channel_events WHERE channel = ?), ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `)
      .get(
        event.channel,
        event.channel,
        event.id,
        event.ts,
        event.fromNode,
        event.fromRole,
        event.kind,
        event.correlationId ?? null,
        body,
      ) as EventRow;
    return toEvent(row);
  },

  listAfter(channel, afterSeq, limit) {
    const rows = getConnection()
      .prepare('SELECT * FROM channel_events WHERE channel = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(channel, afterSeq, limit) as EventRow[];
    return rows.map(toEvent);
  },

  listLatest(channel, limit) {
    const rows = getConnection()
      .prepare('SELECT * FROM channel_events WHERE channel = ? ORDER BY seq DESC LIMIT ?')
      .all(channel, limit) as EventRow[];
    return rows.reverse().map(toEvent);
  },

  listUnclosed(openKind, closingKinds) {
    if (closingKinds.length === 0) return [];
    const placeholders = closingKinds.map(() => '?').join(', ');
    const rows = getConnection()
      .prepare(`
        SELECT * FROM channel_events AS opened
        WHERE opened.kind = ? AND opened.correlation_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM channel_events AS closed
            WHERE closed.channel = opened.channel
              AND closed.correlation_id = opened.correlation_id
              AND closed.seq > opened.seq
              AND closed.kind IN (${placeholders})
          )
        ORDER BY opened.ts ASC
      `)
      .all(openKind, ...closingKinds) as EventRow[];
    return rows.map(toEvent);
  },

  deleteOlderThan(isoTime) {
    return getConnection().prepare('DELETE FROM channel_events WHERE ts < ?').run(isoTime).changes;
  },
};
