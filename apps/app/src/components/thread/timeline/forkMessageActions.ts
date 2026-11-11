import {
  experimental_MESSAGE_ACTION_GROUPS,
  type ExperimentalMessageActionMessage,
  type ThreadChatMessageReference,
} from "@get-bb/plugin-sdk";
import { CORE_PLUGIN_ID } from "@bb/domain";
import { useMemo, useSyncExternalStore } from "react";
import type { PluginMessageActionMenuSlot } from "@/lib/fork-slots";
import {
  getPluginSlotSnapshot,
  subscribePluginSlots,
  type PluginMessageActionSlot,
} from "@/lib/plugin-slots";
import { sdk } from "@/lib/sdk";

const MENU_ID_PREFIX = "fork-menu/";
const MENU_ORDER = 0;
const MENU_SURFACES = ["thread-view", "embedded-chat"] as const;
const CORE_FORK_ID = "fork";

type MenuSlots = readonly PluginMessageActionMenuSlot[];
type ActionSlots = readonly PluginMessageActionSlot[];

function menuSlots(): MenuSlots {
  return getPluginSlotSnapshot().forkMessageActions;
}

function forkMessage(
  message: ThreadChatMessageReference,
  turnId: string | null,
): ExperimentalMessageActionMessage {
  return {
    threadId: message.threadId,
    messageId: message.id,
    turnId,
    role: message.role,
    sourceSeqEnd: message.sourceSeqEnd,
  };
}

function isAvailable(
  slot: PluginMessageActionMenuSlot,
  message: ThreadChatMessageReference,
): boolean {
  if (slot.isAvailable === undefined) return true;
  try {
    return slot.isAvailable(forkMessage(message, null)) === true;
  } catch {
    return false;
  }
}

async function messageTurnId(
  message: ThreadChatMessageReference,
): Promise<string | null> {
  try {
    const found = await sdk.threads.message({
      threadId: message.threadId,
      seq: message.experimental_messageSeq,
    });
    return found.message.id === message.id ? found.message.turnId : null;
  } catch {
    return null;
  }
}

async function runMenuSlot(
  slot: PluginMessageActionMenuSlot,
  message: ThreadChatMessageReference,
): Promise<void> {
  await slot.run(forkMessage(message, await messageTurnId(message)));
}

function menuActionSlot(
  slot: PluginMessageActionMenuSlot,
): PluginMessageActionSlot {
  return {
    id: `${MENU_ID_PREFIX}${slot.id}`,
    pluginId: slot.pluginId,
    generation: slot.generation,
    title: slot.title,
    ...(slot.icon === undefined ? {} : { icon: slot.icon }),
    experimental_surfaces: MENU_SURFACES,
    experimental_placement: "menu",
    experimental_group: experimental_MESSAGE_ACTION_GROUPS.branch,
    experimental_order: MENU_ORDER,
    experimental_item: ({ message }) =>
      isAvailable(slot, message)
        ? { label: slot.title, run: () => runMenuSlot(slot, message) }
        : null,
  };
}

function replacedCoreFork(
  slot: PluginMessageActionSlot,
  replacing: MenuSlots,
): PluginMessageActionSlot {
  const item = slot.experimental_item;
  if (item === undefined) return slot;
  return {
    ...slot,
    experimental_item: (input) =>
      replacing.some((menuSlot) => isAvailable(menuSlot, input.message))
        ? null
        : item(input),
  };
}

function byPluginThenId(
  a: PluginMessageActionMenuSlot,
  b: PluginMessageActionMenuSlot,
): number {
  return a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id);
}

export function withForkMessageActions(
  core: ActionSlots,
  plugins: ActionSlots,
  menu: MenuSlots,
): ActionSlots {
  if (menu.length === 0) return [...core, ...plugins];
  const replacing = menu.filter(
    (slot) => slot.experimental_replaces === "thread.fork",
  );
  const coreSlots =
    replacing.length === 0
      ? core
      : core.map((slot) =>
          slot.pluginId === CORE_PLUGIN_ID && slot.id === CORE_FORK_ID
            ? replacedCoreFork(slot, replacing)
            : slot,
        );
  return [
    ...coreSlots,
    ...plugins,
    ...[...menu].sort(byPluginThenId).map(menuActionSlot),
  ];
}

export function useForkMessageActionSlots(
  core: ActionSlots,
  plugins: ActionSlots,
): ActionSlots {
  const menu = useSyncExternalStore(subscribePluginSlots, menuSlots, menuSlots);
  return useMemo(
    () => withForkMessageActions(core, plugins, menu),
    [core, plugins, menu],
  );
}
