export { WS_OPEN_STATE, connectedClients, broadcastToConnectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { chatRunRegistry, onRunSettled } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
// getShellBufferStats: used by the system module's memory diagnostics route.
export { getShellBufferStats } from './services/shell-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';
// setPendingInputChannelWriter: used by the server entrypoint so permission requests and answers
// are recorded in each session's channel log; restoreInputsLeftOpen (with the two kind constants) so
// requests a previous process left waiting pop up again after a restart.
export {
  INPUT_CLOSING_KINDS,
  INPUT_REQUESTED_KIND,
  restoreInputsLeftOpen,
  setPendingInputChannelWriter,
} from './services/pending-input.service.js';
