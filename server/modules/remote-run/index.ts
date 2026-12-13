// startRemoteRun / createRemoteRunRoutes: used by the server entrypoint to resume jobs and mount `/api/remote-run`.
// createRemoteRunToolsForRun: used by the Claude provider to give each attended run the Remote Run tools.
// describeRemoteRunToolForApproval: used by the Claude provider to show a pipeline's commands, a plan or a decision on its approval prompt.
// isPersonOnlyRemoteRunTool / autoApproveRemoteRunTool / recordRemoteRunToolAnswer: used by the Claude provider's
// permission callback for plan-level approval (plan_propose, in-plan pipeline_submit, decision_request).
export {
  autoApproveRemoteRunTool,
  createRemoteRunRoutes,
  createRemoteRunToolsForRun,
  describeRemoteRunToolForApproval,
  isPersonOnlyRemoteRunTool,
  recordRemoteRunToolAnswer,
  startRemoteRun,
} from '@/modules/remote-run/remote-run.module.js';
// REMOTE_RUN_MCP_SERVER_NAME: used by the Claude provider so the injected server never replaces a user's own MCP server.
export { REMOTE_RUN_MCP_SERVER_NAME } from '@/modules/remote-run/remote-run.tools.js';
