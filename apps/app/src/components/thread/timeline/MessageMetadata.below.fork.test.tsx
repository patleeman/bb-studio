// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExperimentalMessageMetadataPlacement } from "@get-bb/plugin-sdk";
import type { PluginMessageMetadataSlot } from "@/lib/plugin-slots";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import { TestQueryClientProvider } from "@/test/queryClientTestHarness";
import { resetAllCrashedPluginSlotsForTest } from "../../plugin/PluginSlotMount";
import { ConversationMessageContent } from "./ConversationMessageContent";
import {
  BUBBLE_ALIGN_INSET_CLASS,
  PROSE_COLUMN_INSET_CLASS,
} from "./MessageActionBar";
import { MessageMetadata } from "./MessageMetadata";

afterEach(() => {
  cleanup();
  resetAllCrashedPluginSlotsForTest();
  vi.restoreAllMocks();
});

function makeSlot(
  id: string,
  placement: ExperimentalMessageMetadataPlacement,
  component: PluginMessageMetadataSlot["component"],
): PluginMessageMetadataSlot {
  return {
    id,
    pluginId: "studio",
    generation: 1,
    placement,
    component,
  };
}

describe("MessageMetadata below placement", () => {
  it("renders only below-placed slots with side alignment and no duplicate parent inset", () => {
    const slots = [
      makeSlot("above-slot", "above", () => <span>Above pill</span>),
      makeSlot("below-slot", "below", () => <span>Reactions pill</span>),
      makeSlot("action-slot", "actionRow", () => <span>Action pill</span>),
    ];

    const { rerender } = render(
      <MemoryRouter>
        <MessageMetadata
          placement="below"
          slots={slots}
          id="msg_u1"
          threadId="thr_1"
          messageSeq={1}
          role="user"
          initiator="user"
          turnId="turn_1"
          createdAt={1_700_000_000_000}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Above pill")).toBeNull();
    expect(screen.queryByText("Action pill")).toBeNull();
    expect(screen.getByText("Reactions pill")).toBeDefined();

    const userContainer = screen.getByLabelText("Message metadata");
    expect(userContainer.className).toContain("justify-end");
    expect(userContainer.className).toContain("has-[>*>*]:mt-1.5");
    expect(userContainer.className).not.toContain(BUBBLE_ALIGN_INSET_CLASS);
    expect(userContainer.hasAttribute("data-message-action-metadata")).toBe(
      false,
    );

    rerender(
      <MemoryRouter>
        <MessageMetadata
          placement="below"
          slots={slots}
          id="msg_a1"
          threadId="thr_1"
          messageSeq={2}
          role="assistant"
          turnId="turn_1"
          createdAt={1_700_000_000_100}
        />
      </MemoryRouter>,
    );

    const assistantContainer = screen.getByLabelText("Message metadata");
    expect(assistantContainer.className).toContain("justify-start");
    expect(assistantContainer.className).toContain("has-[>*>*]:mt-1.5");
    expect(assistantContainer.className).not.toContain(
      PROSE_COLUMN_INSET_CLASS,
    );
    expect(
      assistantContainer.hasAttribute("data-message-action-metadata"),
    ).toBe(false);
  });

  it("renders belowMetadata between the message body and MessageActionBar for user messages", () => {
    const slots = [
      makeSlot("reactions", "below", () => (
        <span data-testid="user-reactions">👍 1</span>
      )),
    ];

    render(
      <MemoryRouter>
        <RouteNavigationProvider>
          <ConversationMessageContent
            role="user"
            attachments={null}
            initiator="user"
            mentions={[]}
            senderThreadId={null}
            senderThreadTitle={null}
            senderIsPluginSideChat={false}
            systemMessageKind="unlabeled"
            systemMessageSubject={null}
            turnRequest={{
              isGrouped: false,
              kind: "message",
              status: "accepted",
            }}
            text="Hello from user"
            timestamp={1_700_000_000_000}
            threadId="thr_1"
            belowMetadata={
              <MessageMetadata
                placement="below"
                slots={slots}
                id="msg_u1"
                threadId="thr_1"
                messageSeq={1}
                role="user"
                initiator="user"
                turnId="turn_1"
                createdAt={1_700_000_000_000}
              />
            }
          />
        </RouteNavigationProvider>
      </MemoryRouter>,
      { wrapper: TestQueryClientProvider },
    );

    const body = screen.getByText("Hello from user");
    const reactions = screen.getByTestId("user-reactions");
    const actionsButton = screen.getByRole("button", {
      name: "Message actions",
    });

    expect(
      body.compareDocumentPosition(reactions) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      reactions.compareDocumentPosition(actionsButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("renders belowMetadata between the message body and MessageActionBar for assistant messages", () => {
    const slots = [
      makeSlot("reactions", "below", () => (
        <span data-testid="assistant-reactions">🎉 2</span>
      )),
    ];

    render(
      <MemoryRouter>
        <RouteNavigationProvider>
          <ConversationMessageContent
            role="assistant"
            attachments={null}
            id="msg_a1"
            threadId="thr_1"
            turnId="turn_1"
            showActions
            mobileActionDisplay="overflow"
            streaming={false}
            text="Hello from assistant"
            timestamp={1_700_000_000_100}
            belowMetadata={
              <MessageMetadata
                placement="below"
                slots={slots}
                id="msg_a1"
                threadId="thr_1"
                messageSeq={2}
                role="assistant"
                turnId="turn_1"
                createdAt={1_700_000_000_100}
              />
            }
          />
        </RouteNavigationProvider>
      </MemoryRouter>,
      { wrapper: TestQueryClientProvider },
    );

    const body = screen.getByText("Hello from assistant");
    const reactions = screen.getByTestId("assistant-reactions");
    const actionsButton = screen.getByRole("button", {
      name: "Message actions",
    });

    expect(
      body.compareDocumentPosition(reactions) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      reactions.compareDocumentPosition(actionsButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
