// Stars: Studio keeps which items the user starred (src/stars.ts) and
// registers as the host; item headers show a star toggle from here. Every
// plugin bundles its own copy of the kit, so the host lives on `window`
// under a versioned key, as the item chat host does (./item-chat.ts).
import { createWindowHostRegistry } from "./window-host-registry";

export interface ItemStarRef {
  pluginId: string;
  id: string;
}

export interface ItemStarHost {
  /** Whether the item is starred; undefined until the stars have loaded. */
  starred(ref: ItemStarRef): boolean | undefined;
  /** Stars or unstars the item. */
  set(ref: ItemStarRef, starred: boolean): Promise<void>;
}

const hostRegistry = createWindowHostRegistry<ItemStarHost>(
  "__bbStudioItemStar_v1",
  "bb-studio-item-star-change",
);

/** Tells item headers that the host, or what's starred, changed. */
export const itemStarsChanged = hostRegistry.changed;

export const setItemStarHost = hostRegistry.setHost;

/** Studio's star host, or null until it registers. */
export const useItemStarHost = hostRegistry.useHost;

/** Whether the item is starred, re-rendering when stars change. */
export function useItemStarred(ref: ItemStarRef | null): { host: ItemStarHost | null; starred: boolean | undefined } {
  const host = useItemStarHost();
  return { host, starred: host && ref ? host.starred(ref) : undefined };
}
