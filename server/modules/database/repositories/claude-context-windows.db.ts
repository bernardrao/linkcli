import { getConnection } from '@/modules/database/connection.js';

type ContextWindowRow = { context_window: number };

/**
 * Providers keep the context window the Claude SDK reported here, per provider
 * session, so a restarted server shows the real window at once instead of a
 * guess until the session's next turn ends.
 */
export const claudeContextWindowsDb = {
  /** Records (or replaces) the window the SDK reported for a session's turn. */
  remember(providerSessionId: string, contextWindow: number, model: string | null): void {
    getConnection().prepare(`
      INSERT INTO claude_context_windows (provider_session_id, context_window, model, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(provider_session_id) DO UPDATE SET
        context_window = excluded.context_window,
        model = COALESCE(excluded.model, claude_context_windows.model),
        updated_at = excluded.updated_at
    `).run(providerSessionId, contextWindow, model, new Date().toISOString());
  },

  /** The window last reported for this session, or null. */
  getForSession(providerSessionId: string): number | null {
    const row = getConnection()
      .prepare('SELECT context_window FROM claude_context_windows WHERE provider_session_id = ?')
      .get(providerSessionId) as ContextWindowRow | undefined;
    return row ? row.context_window : null;
  },

  /**
   * The most recently reported window, for a session that has not reported
   * one yet: of the same model when one is given and known, else of any.
   */
  getLatest(model?: string | null): number | null {
    const db = getConnection();
    if (model) {
      const sameModel = db
        .prepare('SELECT context_window FROM claude_context_windows WHERE model = ? ORDER BY updated_at DESC LIMIT 1')
        .get(model) as ContextWindowRow | undefined;
      if (sameModel) return sameModel.context_window;
    }
    const latest = db
      .prepare('SELECT context_window FROM claude_context_windows ORDER BY updated_at DESC LIMIT 1')
      .get() as ContextWindowRow | undefined;
    return latest ? latest.context_window : null;
  },
};
