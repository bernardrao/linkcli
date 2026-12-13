/**
 * Names and limits shared by the Remote Run tools, the plan bookkeeping and
 * the channel writer (kept apart so those files do not import each other).
 */

/** The MCP server name; Claude sees the tools as mcp__linkcli__remote_run etc. */
export const REMOTE_RUN_MCP_SERVER_NAME = 'linkcli';

/** The full tool names the approval prompt and the channel log know these tools by. */
export const PIPELINE_SUBMIT_TOOL_NAME = `mcp__${REMOTE_RUN_MCP_SERVER_NAME}__pipeline_submit`;
export const PLAN_PROPOSE_TOOL_NAME = `mcp__${REMOTE_RUN_MCP_SERVER_NAME}__plan_propose`;
export const DECISION_REQUEST_TOOL_NAME = `mcp__${REMOTE_RUN_MCP_SERVER_NAME}__decision_request`;

/** Tools only a person may approve: never by an allow rule, a remembered answer, bypass mode or a plan. */
export const PERSON_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([PLAN_PROPOSE_TOOL_NAME, DECISION_REQUEST_TOOL_NAME]);

/** Pipeline runs a plan allows unless it asks for another number, the most it may ask for, and how long it lasts. */
export const DEFAULT_PLAN_RUNS = 5;
export const MAXIMUM_PLAN_RUNS = 20;
export const PLAN_LIFETIME_HOURS = 24;
