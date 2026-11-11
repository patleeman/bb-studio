import { describe, expect, it, vi } from "vitest";
import type {
  ExperimentalMessageActionItemInput,
  ThreadChatMessageReference,
} from "@get-bb/plugin-sdk";
import { CORE_PLUGIN_ID } from "@bb/domain";
import type { PluginMessageActionMenuSlot } from "@/lib/fork-slots";
import type { PluginMessageActionSlot } from "@/lib/plugin-slots";
import { withForkMessageActions } from "./forkMessageActions";

const MESSAGE: ThreadChatMessageReference = {
  id: "msg_2",
  threadId: "thr_main",
  role: "assistant",
  text: "An answer.",
  sourceSeqEnd: 41,
  experimental_messageSeq: 40,
  experimental_settled: true,
  experimental_attachments: [],
  experimental_imageUrls: [],
};

function menuSlot(
  pluginId: string,
  id: string,
  extra: Partial<PluginMessageActionMenuSlot> = {},
): PluginMessageActionMenuSlot {
  return {
    pluginId,
    id,
    generation: 1,
    title: `${pluginId} ${id}`,
    run: () => {},
    ...extra,
  };
}

function actionSlot(
  pluginId: string,
  id: string,
  label: string,
): PluginMessageActionSlot {
  return {
    pluginId,
    id,
    generation: 0,
    title: label,
    experimental_surfaces: ["thread-view", "embedded-chat"],
    experimental_placement: "menu",
    experimental_item: () => ({ label, run: () => {} }),
  };
}

function itemInput(): ExperimentalMessageActionItemInput<unknown> {
  const input: Partial<ExperimentalMessageActionItemInput<unknown>> = {
    message: MESSAGE,
    requestEdit: null,
    data: undefined,
  };
  return input as ExperimentalMessageActionItemInput<unknown>;
}

function labels(slots: readonly PluginMessageActionSlot[]): (string | null)[] {
  return slots.map(
    (slot) => slot.experimental_item?.(itemInput())?.label ?? null,
  );
}

const CORE_FORK = actionSlot(CORE_PLUGIN_ID, "fork", "Fork into new thread");
const CORE_COPY_LINK = actionSlot(CORE_PLUGIN_ID, "copyLink", "Copy link");
const PLUGIN_FORK = actionSlot("demo", "fork", "Demo fork");

describe("withForkMessageActions", () => {
  it("passes bb's and the plugins' slots through when no plugin has a menu item", () => {
    expect(
      withForkMessageActions([CORE_COPY_LINK, CORE_FORK], [PLUGIN_FORK], []),
    ).toEqual([CORE_COPY_LINK, CORE_FORK, PLUGIN_FORK]);
  });

  it("adds menu items in plugin-id order, in bb's branch group before Fork, on both surfaces", () => {
    const slots = withForkMessageActions(
      [CORE_FORK],
      [],
      [
        menuSlot("zeta", "later", { icon: "Pin" }),
        menuSlot("studio", "fork"),
        menuSlot("studio", "never", { isAvailable: () => false }),
        menuSlot("studio", "broken", {
          isAvailable: () => {
            throw new Error("boom");
          },
        }),
      ],
    );
    expect(labels(slots)).toEqual([
      "Fork into new thread",
      null,
      "studio fork",
      null,
      "zeta later",
    ]);
    const added = slots.slice(1);
    expect(added.map((slot) => slot.id)).toEqual([
      "fork-menu/broken",
      "fork-menu/fork",
      "fork-menu/never",
      "fork-menu/later",
    ]);
    for (const slot of added) {
      expect(slot).toMatchObject({
        experimental_placement: "menu",
        experimental_group: "4_branch",
        experimental_order: 0,
        experimental_surfaces: ["thread-view", "embedded-chat"],
      });
    }
    expect(added[3]?.icon).toBe("Pin");
  });

  it("hides only bb's own Fork, and only on messages a replacing item is available for", () => {
    const available = vi.fn((message: { role: string }) => message.role === "assistant");
    const slots = withForkMessageActions(
      [CORE_COPY_LINK, CORE_FORK],
      [PLUGIN_FORK],
      [
        menuSlot("studio", "fork", {
          experimental_replaces: "thread.fork",
          isAvailable: available,
        }),
      ],
    );
    expect(labels(slots)).toEqual([
      "Copy link",
      null,
      "Demo fork",
      "studio fork",
    ]);
    available.mockReturnValue(false);
    expect(labels(slots)).toEqual([
      "Copy link",
      "Fork into new thread",
      "Demo fork",
      null,
    ]);
  });
});
