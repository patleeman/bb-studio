// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExperimentalMessageActionMessage,
  ExperimentalMessageActionRegistration,
} from "@get-bb/plugin-sdk";
import { conversationRow } from "@/test/fixtures/thread-timeline-rows";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";
import { makeThreadResponse } from "@/test/fixtures/thread-responses";
import { ForkableThread } from "@/test/fixtures/forkable-thread";
import {
  PluginComposerHostProvider,
  type PluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import { emptyPromptDraftState } from "@bb/client-core";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugin-slots";
import { sdk } from "@/lib/sdk";
import { ThreadTimelineRows } from "./ThreadTimelineRows";

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  vi.restoreAllMocks();
});

const THREAD_ID = "thr_main";

const USER_ROW = conversationRow({
  id: "user_row",
  role: "user",
  text: "A question.",
  seq: 6,
  sourceSeqEnd: 7,
  threadId: THREAD_ID,
  turnId: "turn_1",
});

const ASSISTANT_ROW = conversationRow({
  id: "assistant_row",
  role: "assistant",
  text: "An answer.",
  seq: 8,
  sourceSeqEnd: 9,
  threadId: THREAD_ID,
  turnId: "turn_1",
});

function composerHost(): PluginComposerHost {
  let draft = emptyPromptDraftState();
  return {
    scope: {
      kind: "thread",
      threadId: THREAD_ID,
      projectId: "proj_main",
      environmentId: null,
    },
    textEffectKey: `test-composer:${THREAD_ID}`,
    getCurrent: () => draft,
    subscribeDraft: () => () => {},
    setDraft: (next) => {
      draft = next;
    },
    focus: () => {},
  };
}

function registerMenu(
  ...items: ExperimentalMessageActionRegistration[]
): void {
  setPluginSlotRegistrations(
    "studio",
    makePluginRegistrationSet({ forkMessageActions: items }),
  );
}

async function renderTimeline(): Promise<void> {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PluginComposerHostProvider value={composerHost()}>
          <ForkableThread thread={makeThreadResponse({ id: THREAD_ID })} />
          <ThreadTimelineRows
            threadId={THREAD_ID}
            projectId="proj_main"
            timelineRows={[USER_ROW, ASSISTANT_ROW]}
            threadRuntimeDisplayStatus="idle"
          />
        </PluginComposerHostProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await act(async () => {});
}

function openMenu(rowId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(
    `[data-timeline-row-id="${rowId}"]`,
  );
  if (row === null) throw new Error(`no row ${rowId}`);
  fireEvent.pointerDown(
    within(row).getByRole("button", { name: "Message actions" }),
  );
  return screen.getByRole("menu");
}

function menuItemsOf(rowId: string): (string | null)[] {
  const menu = openMenu(rowId);
  const items = within(menu)
    .queryAllByRole("menuitem")
    .map((item) => item.textContent);
  fireEvent.keyDown(menu, { key: "Escape" });
  return items;
}

const FORK_HERE: ExperimentalMessageActionRegistration = {
  id: "fork-conversation",
  title: "Fork conversation from here",
  icon: "Fork",
  experimental_replaces: "thread.fork",
  run: () => {},
};

describe("plugin items in the message ··· menu of the thread view", () => {
  it("leaves bb's menu as it is with no plugin item", async () => {
    await renderTimeline();
    expect(menuItemsOf("assistant_row")).toEqual([
      "Copy link",
      "Add to chat",
      "Fork into new thread",
    ]);
  });

  it("lists an item after Add to chat in place of bb's Fork where it is available", async () => {
    registerMenu(FORK_HERE);
    await renderTimeline();
    expect(menuItemsOf("assistant_row")).toEqual([
      "Copy link",
      "Add to chat",
      "Fork conversation from here",
    ]);
    expect(menuItemsOf("user_row")).toContain("Fork conversation from here");
    expect(menuItemsOf("user_row")).not.toContain("Fork into new thread");
  });

  it("keeps bb's Fork after an item that does not replace it, and where a replacing item is unavailable", async () => {
    registerMenu(
      { id: "pin", title: "Pin message", run: () => {} },
      { ...FORK_HERE, isAvailable: () => false },
    );
    await renderTimeline();
    expect(menuItemsOf("assistant_row")).toEqual([
      "Copy link",
      "Add to chat",
      "Pin message",
      "Fork into new thread",
    ]);
  });

  it("runs the item with the message, its turn read from bb", async () => {
    const ran: ExperimentalMessageActionMessage[] = [];
    const seen: ExperimentalMessageActionMessage[] = [];
    const message = vi.spyOn(sdk.threads, "message").mockResolvedValue({
      message: ASSISTANT_ROW,
      before: [],
      after: [],
    });
    registerMenu({
      ...FORK_HERE,
      isAvailable: (candidate) => {
        seen.push(candidate);
        return candidate.role === "assistant";
      },
      run: (candidate) => {
        ran.push(candidate);
      },
    });
    await renderTimeline();
    expect(menuItemsOf("user_row")).not.toContain(
      "Fork conversation from here",
    );
    expect(menuItemsOf("user_row")).toContain("Copy link");
    openMenu("assistant_row");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Fork conversation from here" }),
    );
    await waitFor(() => expect(ran).toHaveLength(1));
    expect(message).toHaveBeenCalledWith({
      threadId: THREAD_ID,
      seq: ASSISTANT_ROW.messageSeq,
    });
    expect(ran[0]).toEqual({
      threadId: THREAD_ID,
      messageId: "assistant_row",
      turnId: "turn_1",
      role: "assistant",
      sourceSeqEnd: 9,
    });
    expect(seen).toContainEqual({ ...ran[0], turnId: null });
  });

  it("still runs the item, with no turn, when bb cannot read the message", async () => {
    const ran: ExperimentalMessageActionMessage[] = [];
    vi.spyOn(sdk.threads, "message").mockRejectedValue(new Error("offline"));
    registerMenu({
      ...FORK_HERE,
      run: (candidate) => {
        ran.push(candidate);
      },
    });
    await renderTimeline();
    openMenu("assistant_row");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Fork conversation from here" }),
    );
    await waitFor(() => expect(ran).toHaveLength(1));
    expect(ran[0]?.turnId).toBeNull();
  });
});
