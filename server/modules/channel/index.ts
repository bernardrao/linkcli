// startChannel / createChannelRoutes / onChannelEvent: used by the server entrypoint to prune old events,
// mount `/api/channels` and push new events to connected pages.
// appendChannelEvent: used by Remote Run and WebSocket to record what happened in a session's channel.
// findLatestChannelEvent: used by Remote Run to link a job to the permission answer that allowed it.
// listUnclosedChannelEvents: used by the server entrypoint to close requests a previous process left open.
export {
  appendChannelEvent,
  createChannelRoutes,
  findLatestChannelEvent,
  listUnclosedChannelEvents,
  onChannelEvent,
  startChannel,
} from '@/modules/channel/channel.module.js';
