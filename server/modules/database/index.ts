export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
// projectFileTreeIgnoresDb: used by the File Tree module to store each project's extra ignore rules.
export { projectFileTreeIgnoresDb } from '@/modules/database/repositories/project-file-tree-ignores.db.js';
// remoteRunJobsDb: used by Remote Run to persist jobs so they resume after a restart.
export { remoteRunJobsDb } from '@/modules/database/repositories/remote-run-jobs.db.js';
// channelEventsDb: used by Channel to keep each session's append-only event log.
export { channelEventsDb } from '@/modules/database/repositories/channel-events.db.js';
// claudeContextWindowsDb: used by Providers so the reported context window survives a restart.
export { claudeContextWindowsDb } from '@/modules/database/repositories/claude-context-windows.db.js';
// workPlansDb: used by Remote Run to keep the plans the user approved and let in-plan pipeline runs through.
export { workPlansDb } from '@/modules/database/repositories/work-plans.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
