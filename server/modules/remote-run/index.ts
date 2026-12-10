// startRemoteRun / createRemoteRunRoutes: used by the server entrypoint to resume jobs and mount `/api/remote-run`.
// createRemoteRunToolsForRun: used by the Claude provider to give each attended run the remote_run tools.
export { createRemoteRunRoutes, createRemoteRunToolsForRun, startRemoteRun } from '@/modules/remote-run/remote-run.module.js';
// REMOTE_RUN_MCP_SERVER_NAME: used by the Claude provider so the injected server never replaces a user's own MCP server.
export { REMOTE_RUN_MCP_SERVER_NAME } from '@/modules/remote-run/remote-run.tools.js';
