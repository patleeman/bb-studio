// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Panel, PanelGroup } from "react-resizable-panels";
import { TooltipProvider } from "@bb/shared-ui/tooltip";
import {
  createBrowserFixedPanelTab,
  createThreadInfoFixedPanelTab,
} from "@/lib/fixed-panel-tabs-state";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  ThreadSecondaryPanel,
  type SecondaryPanelRenderableTab,
} from "./ThreadSecondaryPanel";
import { SecondaryPanelTabStrip } from "./SecondaryPanelTabStrip";

vi.mock(
  "react-resizable-panels",
  () => import("@/test/react-resizable-panels-stub"),
);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const noop = () => {};

describe("ThreadSecondaryPanel closed inline panel skip", () => {
  it("does not mount panelSurface when closed on desktop with no browser tab", () => {
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    const renderFixedContent = vi.fn(() => <div>Info body</div>);
    const infoTab = createThreadInfoFixedPanelTab();

    const makePanel = (isOpen: boolean) => (
      <Wrapper>
        <TooltipProvider>
          <PanelGroup direction="horizontal">
            <Panel id="main" order={1}>
              main
            </Panel>
            <ThreadSecondaryPanel
              activeTab={infoTab}
              fixedTabs={[
                {
                  ariaLabel: "Show thread info panel",
                  label: "Info",
                  contentFillsRegion: true,
                  renderContent: renderFixedContent,
                  leadingVisual: null,
                  onSelect: noop,
                  tab: infoTab,
                  title: "Thread info",
                },
              ]}
              tabs={[]}
              isConversationCollapsed={false}
              isOpen={isOpen}
              onClose={noop}
              onCollapse={noop}
              onTabReorder={noop}
              onOpenNewTab={noop}
              onPanelFocus={noop}
              onToggleConversationCollapse={noop}
              renderAsDrawer={false}
              splitPanelStateId="thr_closed"
            />
          </PanelGroup>
        </TooltipProvider>
      </Wrapper>
    );

    const view = render(makePanel(false));
    expect(renderFixedContent).not.toHaveBeenCalled();
    expect(screen.queryByText("Info body")).toBeNull();

    view.rerender(makePanel(true));
    expect(renderFixedContent).toHaveBeenCalled();
    expect(screen.getByText("Info body")).not.toBeNull();
  });

  it("keeps panelSurface mounted while closed when a browser tab is present", () => {
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    const browserTab = createBrowserFixedPanelTab({
      environmentId: null,
      url: "https://example.invalid",
    });
    const renderBrowserDeck = vi.fn(() => <div>Native browser deck</div>);
    const tabs: SecondaryPanelRenderableTab[] = [
      {
        label: "Browser",
        leadingVisual: null,
        onClose: noop,
        onSelect: noop,
        renderContent: () => null,
        statusLabel: null,
        tab: browserTab,
      },
    ];

    render(
      <Wrapper>
        <TooltipProvider>
          <PanelGroup direction="horizontal">
            <Panel id="main" order={1}>
              main
            </Panel>
            <ThreadSecondaryPanel
              activeTab={browserTab}
              fixedTabs={[]}
              tabs={tabs}
              renderBrowserDeck={renderBrowserDeck}
              isConversationCollapsed={false}
              isOpen={false}
              onClose={noop}
              onCollapse={noop}
              onTabReorder={noop}
              onOpenNewTab={noop}
              onPanelFocus={noop}
              onToggleConversationCollapse={noop}
              renderAsDrawer={false}
              splitPanelStateId="thr_browser"
            />
          </PanelGroup>
        </TooltipProvider>
      </Wrapper>,
    );

    expect(renderBrowserDeck).toHaveBeenCalled();
    expect(screen.getByText("Native browser deck")).not.toBeNull();
  });
});

describe("SecondaryPanelTabStrip revealActiveTab guard", () => {
  it("skips scrollIntoView when the strip has no overflow or 0px width", () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    render(
      <SecondaryPanelTabStrip
        activeTabId="tab-1"
        tabs={[
          {
            label: "index.ts",
            isPinned: false,
            leadingVisual: null,
            statusLabel: null,
            onSelect: noop,
            onClose: noop,
            renderContent: () => null,
            tab: { id: "tab-1", kind: "new-tab" },
          },
        ]}
        onReorderTab={noop}
        usesDesktopChrome={false}
        isPanelOpen={false}
      />,
    );

    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
