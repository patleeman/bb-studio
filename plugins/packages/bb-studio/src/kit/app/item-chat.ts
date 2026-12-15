// An item's home thread: the one thread its chat and quotes go to. Studio
// Chat keeps the links and registers as the host; item views use it from
// here, as the header's thread chip and a viewer's "Send to thread" do.
// Every plugin bundles its own copy of the kit, so the host lives on
// `window` under a versioned key.
import { useEffect } from "react";
import type { ItemQuote } from "../format";
import { createWindowHostRegistry } from "./window-host-registry";

export interface ItemChatRef {
  pluginId: string;
  id: string;
}

export interface HomeThread {
  threadId: string;
  title: string;
  /** "chosen" was started or picked for the item; "created" is the thread that made it. */
  origin: "chosen" | "created";
}

export interface ItemChatHost {
  /** The item's home thread; null for none, undefined until it has loaded. */
  home(ref: ItemChatRef): HomeThread | null | undefined;
  /** Loads the home thread if it isn't known yet. */
  watch(ref: ItemChatRef): void;
  /** Shows the linked conversation, or a composer when the item has none. */
  open(ref: ItemChatRef): void;
  /** Starts another conversation about the item. */
  start(ref: ItemChatRef): void;
  /**
   * Sends the quote to the home thread and shows it. Without a home thread,
   * opens the new-thread composer holding the quote and resolves to null.
   */
  send(ref: ItemChatRef, quote: ItemQuote): Promise<string | null>;
}

const hostRegistry = createWindowHostRegistry<ItemChatHost>(
  "__bbStudioItemChat_v1",
  "bb-studio-item-chat-change",
);

/** Tells item views that the host, or a home thread it knows, changed. */
export const itemChatChanged = hostRegistry.changed;

export const setItemChatHost = hostRegistry.setHost;

/** Studio's item chat host, or null until it registers. */
export const useItemChat = hostRegistry.useHost;

/** `ref`'s home thread: null for none or no host, undefined while loading. */
export function useHomeThread(ref: ItemChatRef | null): HomeThread | null | undefined {
  const host = useItemChat();
  const pluginId = ref?.pluginId;
  const id = ref?.id;
  useEffect(() => {
    if (host && pluginId && id) host.watch({ pluginId, id });
  }, [host, pluginId, id]);
  if (!host || !pluginId || !id) return null;
  return host.home({ pluginId, id });
}
