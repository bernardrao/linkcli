import { getConnection } from '@/modules/database/connection.js';
import type { WorkPlan, WorkPlanStep } from '@/shared/types.js';

type WorkPlanRow = {
  plan_id: string;
  session_id: string;
  project_path: string;
  goal: string;
  scope_json: string;
  steps_json: string;
  base_commit: string;
  max_runs: number;
  runs_used: number;
  status: string;
  close_reason: string | null;
  created_at: string;
  expires_at: string;
  closed_at: string | null;
};

function parseList<T>(json: string): T[] {
  try {
    const value = JSON.parse(json);
    return Array.isArray(value) ? value as T[] : [];
  } catch {
    return [];
  }
}

function toPlan(row: WorkPlanRow): WorkPlan {
  return {
    planId: row.plan_id,
    sessionId: row.session_id,
    projectPath: row.project_path,
    goal: row.goal,
    scope: parseList<string>(row.scope_json).filter((entry) => typeof entry === 'string'),
    steps: parseList<WorkPlanStep>(row.steps_json),
    baseCommit: row.base_commit,
    maxRuns: row.max_runs,
    runsUsed: row.runs_used,
    status: row.status === 'active' ? 'active' : 'closed',
    closeReason: row.close_reason,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    closedAt: row.closed_at,
  };
}

/**
 * Work plans the user approved (plan_propose), used by the Remote Run module
 * to let a session's pipeline runs through without asking again while they
 * stay inside the plan. Times are ISO strings, compared as text.
 */
export const workPlansDb = {
  /** Stores a newly approved plan and closes the session's earlier active plans in the same project. */
  insertActive(plan: WorkPlan): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare(`
        UPDATE work_plans SET status = 'closed', close_reason = 'superseded', closed_at = ?
        WHERE session_id = ? AND project_path = ? AND status = 'active'
      `).run(plan.createdAt, plan.sessionId, plan.projectPath);
      db.prepare(`
        INSERT INTO work_plans (plan_id, session_id, project_path, goal, scope_json, steps_json, base_commit,
          max_runs, runs_used, status, close_reason, created_at, expires_at, closed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL)
      `).run(
        plan.planId, plan.sessionId, plan.projectPath, plan.goal, JSON.stringify(plan.scope), JSON.stringify(plan.steps),
        plan.baseCommit, plan.maxRuns, plan.runsUsed, plan.createdAt, plan.expiresAt,
      );
    })();
  },

  get(planId: string): WorkPlan | null {
    const row = getConnection().prepare('SELECT * FROM work_plans WHERE plan_id = ?').get(planId) as WorkPlanRow | undefined;
    return row ? toPlan(row) : null;
  },

  /** The session's active, unexpired plan for this project, or null. */
  getActive(sessionId: string, projectPath: string, now: string): WorkPlan | null {
    const row = getConnection().prepare(`
      SELECT * FROM work_plans
      WHERE session_id = ? AND project_path = ? AND status = 'active' AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1
    `).get(sessionId, projectPath, now) as WorkPlanRow | undefined;
    return row ? toPlan(row) : null;
  },

  /** Counts one run against the plan; false when it is closed, expired or used up (nothing changes then). */
  useRun(planId: string, now: string): boolean {
    const result = getConnection().prepare(`
      UPDATE work_plans SET runs_used = runs_used + 1
      WHERE plan_id = ? AND status = 'active' AND expires_at > ? AND runs_used < max_runs
    `).run(planId, now);
    return result.changes === 1;
  },

  /** Closes an active plan with a reason ("approved", "superseded"...); false when it was not active. */
  close(planId: string, reason: string, now: string): boolean {
    const result = getConnection().prepare(`
      UPDATE work_plans SET status = 'closed', close_reason = ?, closed_at = ?
      WHERE plan_id = ? AND status = 'active'
    `).run(reason, now, planId);
    return result.changes === 1;
  },
};
