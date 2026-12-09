import { rpcContract as loops } from './loops/contract';
import { scheduledContract as scheduled } from './loops/scheduled';
import { rpcContract as code } from "./code/contract";
import { rpcContract as decisions } from "./decisions/contract";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { rpcContract as studio } from "./contract";
import { rpcContract as chat } from "./chat/contract";
import { rpcContract as artifacts } from "./artifacts/contract";
import { rpcContract as drawings } from "./draw/contract";
import { rpcContract as designs } from "./design/contract";
import { rpcContract as recordings } from "./talk/shared/contract";
import { rpcContract as pages } from "./pages/contract";
import { rpcContract as minis } from "./minis/contract";
import { rpcContract as notes } from "./pages/notes-contract";
import { voiceLiveContract as voiceLive } from "./voice/live/contract";
import { settingsContract as settings } from "./settings/contract";
import { memoryRpcContract as memory } from "./memory/contract";
import { linksContract as links } from "./links/contract";
import { tasksContract as tasks } from "./tasks/rpc-contract";
import { rpcContract as work } from "./work/contract";
import { workspaceEvents } from "./workbench-agent/workspace-contract";
import { workspaceRpcContract as workspace } from "./workbench-agent/contract";
import { botThreadsEvents } from "./bot/threads-contract";
import { needsYouClientContract as needsYou } from "./needs-you/contract";
import { askRpcContract as ask } from "./ask/contract";
import { routerContract as router } from "./router/contract";
import { messageReactionsEvents, reactionsRpcContract as reactions } from "./reactions/contract";
import { feedClientContract, feedEvents, feedItem, feedPayloadSchemas, feedPublisher, feedRpcContract as feed, FEED_CHANGED_CHANNEL } from "./feed/contract";
export const contractParts = { loops, scheduled, code, decisions, studio, chat, artifacts, drawings, designs, recordings, pages, notes, minis, voiceLive, settings, memory, links, tasks, work, workspace, feed, needsYou, ask, router, reactions };
export const rpcContract = defineRpcContract({ ...loops, ...scheduled, ...code, ...decisions, ...studio, ...chat, ...artifacts, ...drawings, ...designs, ...recordings, ...pages, ...notes, ...minis, ...voiceLive, ...settings, ...memory, ...links, ...tasks, ...work, ...workspace, ...feed, ...needsYou, ...ask, ...router, ...reactions });
export const realtimeEvents = { ...botThreadsEvents, ...workspaceEvents, ...feedEvents, ...messageReactionsEvents };

/**
 * Generated into Swift before any native code references them (the
 * generator otherwise keeps only what the app uses): the feed's client
 * methods, its channel, and one payload type per kind (`Studio.FeedEmailPayload`).
 */
export const swiftPinned = {
  methods: Object.keys(feedClientContract),
  channels: [FEED_CHANGED_CHANNEL],
  types: {
    FeedPublisher: feedPublisher,
    FeedItem: feedItem,
    ...Object.fromEntries(Object.entries(feedPayloadSchemas).map(([kind, schema]) => [`Feed${kind.replace(/(^|_)([a-z])/g, (_, _s, c: string) => c.toUpperCase())}Payload`, schema])),
  },
};
