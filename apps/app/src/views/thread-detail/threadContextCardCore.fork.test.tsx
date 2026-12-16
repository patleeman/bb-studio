// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { Provider as JotaiProvider, createStore } from "jotai";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExperimentalThreadContextCardProps } from "@get-bb/plugin-sdk";
import { TooltipProvider } from "@bb/shared-ui/tooltip";
import {
  ThreadContextCard,
  ThreadContextCardHeaderButton,
  ThreadContextCardProvider,
} from "@/components/plugin/PluginThreadContextCard";
import { SurfaceInfoSection } from "@/components/plugin/ThreadContextCardSection";
import {
  removePluginSlotRegistrations,
  setPluginSlotRegistrations,
} from "@/lib/plugin-slots";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CORE_THREAD_CONTEXT_ITEMS } from "@/lib/core-thread-context";
import { useForkVisibleContextCardEntries } from "./threadContextCardCore.fork";

function PluginSection({ threadId }: ExperimentalThreadContextCardProps) {
  return (
    <SurfaceInfoSection label="Deploys">
      <p>Deploys for {threadId}</p>
    </SurfaceInfoSection>
  );
}

function hideChildThreads() {
  setPluginSlotRegistrations(
    "studio",
    makePluginRegistrationSet({
      hiddenHostEntries: [
        {
          id: "context-card",
          contextCard: ["childThreads"],
        },
      ],
    }),
  );
}

function renderPane(paneWidth: number) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(
    paneWidth,
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
    <JotaiProvider store={createStore()}>
      <TooltipProvider>
        <MemoryRouter>
          <ThreadContextCardProvider
            enabled
            coreItems={CORE_THREAD_CONTEXT_ITEMS}
            threadId="thr_1"
            projectId="proj_1"
            environment={null}
          >
            <header>
              <ThreadContextCardHeaderButton />
            </header>
            <div data-scroll-overlay="">
              <ThreadContextCard />
            </div>
          </ThreadContextCardProvider>
        </MemoryRouter>
      </TooltipProvider>
    </JotaiProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  removePluginSlotRegistrations("first");
  removePluginSlotRegistrations("studio");
  vi.restoreAllMocks();
});

describe("Studio's thread context card entries", () => {
  it("keep core's entries until a plugin hides them via experimental_hideHostEntries", () => {
    const entries = [{ id: "childThreads" }, { id: "other" }];
    const { result, rerender } = renderHook(() =>
      useForkVisibleContextCardEntries(entries),
    );
    expect(result.current).toEqual(entries);
    hideChildThreads();
    rerender();
    expect(result.current).toEqual([{ id: "other" }]);
  });

  it("shows the empty state in card layout when nothing has content", () => {
    hideChildThreads();
    renderPane(1600);
    const card = screen.getByRole("group", { name: "Thread context" });
    expect(card.textContent).not.toContain("Child threads");
    expect(card.textContent).toContain("Nothing to show yet");
  });

  it("list no child threads in the banner layout's popover", () => {
    hideChildThreads();
    renderPane(900);
    fireEvent.click(screen.getByRole("button", { name: "Thread context" }));
    const card = screen.getByRole("group", { name: "Thread context" });
    expect(card.textContent).not.toContain("Child threads");
    expect(card.textContent).toContain("Nothing to show yet");
  });

  it("still show a plugin's section", () => {
    hideChildThreads();
    setPluginSlotRegistrations(
      "first",
      makePluginRegistrationSet({
        threadContextCardSections: [
          {
            id: "deploys",
            group: "2_deploys",
            component: PluginSection,
            legacyTitle: null,
          },
        ],
      }),
    );
    renderPane(1600);
    expect(
      screen.getByRole("button", { name: "Unpin thread context" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("group", { name: "Thread context" }).textContent,
    ).toContain("Deploys for thr_1");
    expect(screen.queryByText("Child threads")).toBeNull();
  });
});
