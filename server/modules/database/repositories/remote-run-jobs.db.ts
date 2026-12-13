import { getConnection } from '@/modules/database/connection.js';
import type { RemoteRunJob, RemoteRunJobStatus, RemoteRunJobStore } from '@/shared/types.js';

type JobRow = {
  job_id: string;
  runner: string;
  project_path: string;
  remote_dir: string;
  command: string;
  status: string;
  exit_code: number | null;
  error: string | null;
  note: string | null;
  log_bytes: number;
  cancel_requested: number;
  session_id: string | null;
  created_at: string;
  sync_started_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  commit_sha: string | null;
  pipeline_id: string | null;
  pipeline_step: string | null;
  after_job_id: string | null;
};

const COLUMN_BY_FIELD: Record<keyof Omit<RemoteRunJob, 'jobId'>, keyof JobRow> = {
  runner: 'runner',
  projectPath: 'project_path',
  remoteDir: 'remote_dir',
  command: 'command',
  status: 'status',
  exitCode: 'exit_code',
  error: 'error',
  note: 'note',
  logBytes: 'log_bytes',
  cancelRequested: 'cancel_requested',
  sessionId: 'session_id',
  createdAt: 'created_at',
  syncStartedAt: 'sync_started_at',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  commit: 'commit_sha',
  pipelineId: 'pipeline_id',
  pipelineStep: 'pipeline_step',
  afterJobId: 'after_job_id',
};

function toJob(row: JobRow): RemoteRunJob {
  return {
    jobId: row.job_id,
    runner: row.runner,
    projectPath: row.project_path,
    remoteDir: row.remote_dir,
    command: row.command,
    status: row.status as RemoteRunJobStatus,
    exitCode: row.exit_code,
    error: row.error,
    note: row.note,
    logBytes: row.log_bytes,
    cancelRequested: row.cancel_requested === 1,
    sessionId: row.session_id,
    createdAt: row.created_at,
    syncStartedAt: row.sync_started_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    commit: row.commit_sha ?? null,
    pipelineId: row.pipeline_id ?? null,
    pipelineStep: row.pipeline_step ?? null,
    afterJobId: row.after_job_id ?? null,
  };
}

function toColumnValue(value: unknown): unknown {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value;
}

/** Remote Run keeps its job records here so queued and running jobs survive a server restart. */
export const remoteRunJobsDb: RemoteRunJobStore = {
  insert(job) {
    const fields = Object.keys(COLUMN_BY_FIELD) as (keyof typeof COLUMN_BY_FIELD)[];
    const columns = ['job_id', ...fields.map((field) => COLUMN_BY_FIELD[field])];
    getConnection()
      .prepare(`INSERT INTO remote_run_jobs (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(job.jobId, ...fields.map((field) => toColumnValue(job[field])));
  },

  update(jobId, changes) {
    const fields = (Object.keys(changes) as (keyof typeof COLUMN_BY_FIELD)[]).filter((field) => field in COLUMN_BY_FIELD);
    if (fields.length === 0) return;
    getConnection()
      .prepare(`UPDATE remote_run_jobs SET ${fields.map((field) => `${COLUMN_BY_FIELD[field]} = ?`).join(', ')} WHERE job_id = ?`)
      .run(...fields.map((field) => toColumnValue(changes[field])), jobId);
  },

  get(jobId) {
    const row = getConnection().prepare('SELECT * FROM remote_run_jobs WHERE job_id = ?').get(jobId) as JobRow | undefined;
    return row ? toJob(row) : null;
  },

  list({ limit, projectPath }) {
    const rows = projectPath
      ? getConnection()
        .prepare('SELECT * FROM remote_run_jobs WHERE project_path = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
        .all(projectPath, limit)
      : getConnection().prepare('SELECT * FROM remote_run_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit);
    return (rows as JobRow[]).map(toJob);
  },

  listUnfinished() {
    const rows = getConnection()
      .prepare("SELECT * FROM remote_run_jobs WHERE status IN ('queued', 'syncing', 'running') ORDER BY created_at ASC, rowid ASC")
      .all() as JobRow[];
    return rows.map(toJob);
  },
};
