import { scheduledContract as scheduled } from "./scheduled";
import { rpcContract as code } from "./code/contract";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { rpcContract as studio } from "./contract";
import { rpcContract as drawings } from "./draw/contract";
import { rpcContract as designs } from "./design/contract";
import { rpcContract as recordings } from "./talk/shared/contract";
import { rpcContract as pages } from "./pages/contract";
import { rpcContract as notes } from "./pages/notes-contract";
import { settingsContract as settings } from "./settings/contract";
import { memoryRpcContract as memory } from "./memory/contract";
import { linksContract as links } from "./links/contract";
import { workspaceEvents } from "./workbench-agent/workspace-contract";
import { workspaceRpcContract as workspace } from "./workbench-agent/contract";
import { botThreadsEvents } from "./bot/threads-contract";
import { needsYouClientContract as needsYou } from "./needs-you/contract";
import { councilsContract as councils } from "./councils/contract";
export const contractParts = { scheduled, code, studio, drawings, designs, recordings, pages, notes, settings, memory, links, workspace, needsYou, councils };
export const rpcContract = defineRpcContract({ ...scheduled, ...code, ...studio, ...drawings, ...designs, ...recordings, ...pages, ...notes, ...settings, ...memory, ...links, ...workspace, ...needsYou, ...councils });
export const realtimeEvents = { ...botThreadsEvents, ...workspaceEvents };

export const swiftPinned = {
  methods: [] as string[],
  channels: [] as string[],
  types: {},
};
