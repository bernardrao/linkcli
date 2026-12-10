import { getConnection } from '@/modules/database/connection.js';

function parsePatterns(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(typeof raw === 'string' ? raw : '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((line): line is string => typeof line === 'string') : [];
  } catch {
    return [];
  }
}

/** File Tree uses this repository to keep each project's extra ignore rules outside the project's own files. */
export const projectFileTreeIgnoresDb = {
  /** The project's gitignore-style lines, in order; empty when none were saved. */
  getPatterns(projectId: string): string[] {
    const row = getConnection()
      .prepare('SELECT patterns FROM project_file_tree_ignores WHERE project_id = ?')
      .get(projectId) as { patterns?: string } | undefined;
    return parsePatterns(row?.patterns);
  },

  /** Replaces the project's lines; an empty list removes the row. */
  setPatterns(projectId: string, patterns: string[]): void {
    const db = getConnection();
    if (patterns.length === 0) {
      db.prepare('DELETE FROM project_file_tree_ignores WHERE project_id = ?').run(projectId);
      return;
    }
    db.prepare(`
      INSERT INTO project_file_tree_ignores (project_id, patterns, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(project_id) DO UPDATE SET patterns = excluded.patterns, updated_at = CURRENT_TIMESTAMP
    `).run(projectId, JSON.stringify(patterns));
  },
};
