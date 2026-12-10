// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TALK_INSERT_EVENT, TALK_TOGGLE_EVENT } from "../../pages/ui/talk";
import type { DatasetReviewView as ReviewData, VerdictRecord } from "../shared";

const rpcCall = vi.fn();
const rpcClient = { call: rpcCall };
const navMocks = vi.hoisted(() => ({
  toPluginPanel: vi.fn(),
  popOut: vi.fn(async (_options: { path: string; title?: string }) => true),
  workbenchOpen: vi.fn(async (_spec: unknown, _options: unknown): Promise<string | null> => "tab-key-1"),
}));
const workbenchApi = {
  threadId: "thr_1",
  open: navMocks.workbenchOpen,
  layout: () => ({ panel: "open", widthPercent: 40, conversation: "shown", panes: [{ tabs: [], widthPercent: 100 }] }),
  list: () => ({ open: true, selectedKey: null, tabs: [] }),
  close: () => true,
  focus: () => true,
  arrange: () => true,
  isTyping: () => false,
};

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => rpcClient,
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  useBbNavigate: () => ({
    toPluginPanel: navMocks.toPluginPanel,
    toThread: vi.fn(),
    openUrl: vi.fn(() => true),
    experimental_workbench: (threadId?: string) => (!threadId || threadId === "thr_1" ? workbenchApi : null),
    experimental_popOut: navMocks.popOut,
  }),
}));

vi.mock("../../kit/ui/index", async (original) => ({
  ...(await original<object>()),
  Icon: ({ name }: { name: string }) => <i data-icon={name} />,
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const { DatasetReviewView } = await import("./DatasetReviewView");
const { ReviewCard } = await import("../app");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  rpcCall.mockReset();
  navMocks.toPluginPanel.mockReset();
  navMocks.popOut.mockReset().mockResolvedValue(true);
  navMocks.workbenchOpen.mockReset().mockResolvedValue("tab-key-1");
  delete document.documentElement.dataset.bbTalk;
  delete document.documentElement.dataset.bbTalkField;
  delete document.documentElement.dataset.bbTalkPhase;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const $ = (selector: string) => host.querySelector<HTMLElement>(selector);

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function makePairReview(overrides: Partial<ReviewData> = {}): ReviewData {
  return {
    id: "rev_0123456789abcdef",
    title: "Visual Pair Eval",
    stage: "pair",
    gradingMode: "pairwise",
    blind: true,
    sourcePath: null,
    threadId: "thr_1",
    tags: ["layout-bug", "off-prompt"],
    rendererHtml: null,
    rows: [
      {
        id: "r1",
        label: "Landing hero",
        prompt: "Design a hero card",
        a: { kind: "text", label: "Model Alpha", text: "Alpha output" },
        b: { kind: "text", label: "Model Beta", text: "Beta output" },
        judge: { verdict: "a", rationale: "Alpha is cleaner", label: "Judge-v1" },
      },
      {
        id: "r2",
        label: "Pricing grid",
        prompt: "Design a pricing grid",
        a: { kind: "text", label: "Model Alpha", text: "Alpha pricing" },
        b: { kind: "text", label: "Model Beta", text: "Beta pricing" },
        judge: { verdict: "b", rationale: "Beta aligns columns" },
      },
    ],
    verdicts: {},
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function setupDefaultRpc(review: ReviewData) {
  let state = structuredClone(review);
  rpcCall.mockImplementation(async (method: string, input: Record<string, unknown>) => {
    if (method === "datasetReview.get") {
      return { review: structuredClone(state) };
    }
    if (method === "datasetReview.saveVerdict") {
      const verdict: VerdictRecord = {
        rowId: input.rowId as string,
        verdict: input.verdict as string | null,
        tags: input.tags as string[],
        comment: input.comment as string,
        stepComments: input.stepComments as VerdictRecord["stepComments"],
        updatedAt: Date.now(),
      };
      const tags = [...state.tags];
      for (const t of verdict.tags) {
        if (!tags.includes(t)) tags.push(t);
      }
      state = { ...state, tags, verdicts: { ...state.verdicts, [verdict.rowId]: verdict } };
      return { verdict, tags };
    }
    if (method === "datasetReview.setBlind") {
      state = { ...state, blind: input.blind as boolean };
      return { blind: state.blind };
    }
    if (method === "datasetReview.sendFeedback") {
      return { sent: true, threadId: "thr_1", summary: "ok", sidecarPath: null };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
}

async function renderReview(review: ReviewData) {
  setupDefaultRpc(review);
  await act(async () => {
    root.render(<DatasetReviewView reviewId={review.id} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe("DatasetReviewView", () => {
  it("implements blind-until-voted reveal behavior and Open mode toggle", async () => {
    await renderReview(makePairReview({ blind: true }));

    // Minimal top bar: no stage·mode pill
    expect(host.querySelector("header")?.textContent).not.toContain("pair ·");
    expect($("[data-testid='review-progress']")?.textContent).toBe("0/2");

    // Row 1 unreviewed & blind: candidate labels & judge hidden, queue dot neutral
    expect($("[data-testid='candidate-a-label']")?.textContent).toBe("Candidate A");
    expect($("[data-testid='candidate-b-label']")?.textContent).toBe("Candidate B");
    expect($("[data-testid='judge-reveal']")).toBeNull();
    expect($("[data-testid='queue-dot-r1']")?.dataset.status).toBe("unreviewed");

    // Vote "B wins" on row 1 -> reveals row 1 candidate labels + judge rationale + Disagreed badge
    await act(async () => {
      $("[data-testid='verdict-b']")!.click();
    });
    expect($("[data-testid='candidate-a-label']")?.textContent).toBe("Model Alpha");
    expect($("[data-testid='candidate-b-label']")?.textContent).toBe("Model Beta");
    expect($("[data-testid='judge-reveal']")?.textContent).toContain("Alpha is cleaner");
    expect($("[data-testid='judge-agreement-badge']")?.textContent).toBe("Disagreed");
    expect($("[data-testid='queue-dot-r1']")?.dataset.status).toBe("disagreed");
    expect($("[data-testid='review-progress']")?.textContent).toBe("1/2");
    expect($("[data-testid='review-agreement']")?.textContent).toBe("0% agree");

    // Row 2 is still unreviewed -> remains blind!
    await act(async () => {
      $("[data-testid='queue-row-r2']")!.click();
    });
    expect($("[data-testid='candidate-a-label']")?.textContent).toBe("Candidate A");
    expect($("[data-testid='candidate-b-label']")?.textContent).toBe("Candidate B");
    expect($("[data-testid='judge-reveal']")).toBeNull();
    expect($("[data-testid='queue-dot-r2']")?.dataset.status).toBe("unreviewed");

    // Toggle Blind OFF -> reveals row 2 upfront before voting
    await act(async () => {
      $("[data-testid='toggle-blind']")!.click();
    });
    expect($("[data-testid='candidate-a-label']")?.textContent).toBe("Model Alpha");
    expect($("[data-testid='candidate-b-label']")?.textContent).toBe("Model Beta");
    expect($("[data-testid='judge-reveal']")?.textContent).toContain("Beta aligns columns");
  });

  it("supports collapsible queue, keyboard shortcuts, and ignores shortcuts while typing", async () => {
    await renderReview(makePairReview({ blind: true }));

    expect($("[data-testid='review-queue']")).not.toBeNull();
    // Press '[' to collapse queue
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
    });
    expect($("[data-testid='review-queue']")).toBeNull();

    // Press '[' again to restore
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
    });
    expect($("[data-testid='review-queue']")).not.toBeNull();

    // Press 'a' to vote A wins on row 1
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    });
    expect($("[data-testid='review-progress']")?.textContent).toBe("1/2");

    // Press 'j' to move to row 2
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect($("[data-testid='row-prompt']")?.textContent).toContain("Design a pricing grid");

    // Focus textarea and press 'a' — should NOT trigger verdict on row 2
    const textarea = $("[data-testid='row-comment-input']") as HTMLTextAreaElement;
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    });
    expect($("[data-testid='review-progress']")?.textContent).toBe("1/2");
  });

  it("renders transcript stage with step-pinned notes and single stage with reference", async () => {
    const transcriptReview = makePairReview({
      stage: "transcript",
      gradingMode: "binary",
      blind: false,
      rows: [
        {
          id: "t1",
          label: "Build failed",
          steps: [
            { index: 0, role: "user", text: "Run build" },
            { index: 1, role: "tool", name: "bash", args: "pnpm build", error: "TS2304" },
          ],
        },
      ],
    });
    await renderReview(transcriptReview);

    expect($("[data-testid='stage-transcript']")).not.toBeNull();
    expect($("[data-testid='transcript-step-1']")?.textContent).toContain("TS2304");

    // Pin a note on step 2 (@step #2)
    await act(async () => {
      $("[data-testid='pin-step-1']")!.click();
    });
    const pinInput = $("[data-testid='pin-step-input-1']") as HTMLInputElement;
    await act(async () => {
      setInputValue(pinInput, "Missing import");
    });
    await act(async () => {
      $("[data-testid='pin-step-save-1']")!.click();
    });
    expect($("[data-testid='step-comment-1']")?.textContent).toContain("@step #2");
    expect($("[data-testid='step-comment-1']")?.textContent).toContain("Missing import");

    // Single stage with reference
    const singleReview = makePairReview({
      id: "rev_fedcba9876543210",
      stage: "single",
      gradingMode: "binary",
      blind: false,
      rows: [
        {
          id: "s1",
          label: "SQL query",
          prompt: "Count active users",
          output: { kind: "code", label: "gpt-x", text: "SELECT count(*) FROM users;" },
          reference: { kind: "code", label: "Reference", text: "SELECT count(*) FROM users WHERE active = 1;" },
        },
      ],
    });
    await renderReview(singleReview);
    expect($("[data-testid='stage-single']")).not.toBeNull();
    expect($("[data-testid='single-output-label']")?.textContent).toBe("Output · gpt-x");
    expect(host.textContent).toContain("WHERE active = 1");
  });

  it("tucks tags into a popover button, supports tag creation, Talk dictation, and Send feedback", async () => {
    document.documentElement.dataset.bbTalk = "idle";
    await renderReview(makePairReview());

    // Tag chips are NOT shown inline in the bottom dock
    expect($("[data-testid='tag-chip-layout-bug']")).toBeNull();
    expect($("[data-testid='tags-toggle']")?.textContent).toContain("Tags");

    // Open Tags popover, toggle existing tag, and create a new tag
    await act(async () => {
      $("[data-testid='tags-toggle']")!.click();
    });
    expect($("[data-testid='tags-popover']")).not.toBeNull();
    await act(async () => {
      $("[data-testid='tag-chip-layout-bug']")!.click();
    });
    const newTagInput = $("[data-testid='new-tag-input']") as HTMLInputElement;
    await act(async () => {
      setInputValue(newTagInput, "contrast");
    });
    await act(async () => {
      $("[data-testid='new-tag-add']")!.click();
    });
    expect($("[data-testid='tags-toggle']")?.textContent).toContain("Tags (2)");

    // Talk dictation button is rendered when Talk is available
    const dictateBtn = $("[data-testid='dictate-note-btn']");
    expect(dictateBtn).not.toBeNull();

    let toggleEvents = 0;
    const onToggle = () => {
      toggleEvents++;
    };
    host.addEventListener(TALK_TOGGLE_EVENT, onToggle);
    await act(async () => {
      dictateBtn!.click();
    });
    host.removeEventListener(TALK_TOGGLE_EVENT, onToggle);
    expect(toggleEvents).toBe(1);

    // Dispatch Talk insert event -> populates notes textarea and saves verdict
    const talkField = host.querySelector<HTMLElement>("[data-talk-field]")!;
    await act(async () => {
      talkField.dispatchEvent(
        new CustomEvent(TALK_INSERT_EVENT, {
          bubbles: true,
          cancelable: true,
          detail: { text: "Needs better spacing.\n\nAlso check contrast." },
        }),
      );
    });
    const textarea = $("[data-testid='row-comment-input']") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Needs better spacing.\nAlso check contrast.");
    expect(rpcCall).toHaveBeenCalledWith(
      "datasetReview.saveVerdict",
      expect.objectContaining({
        rowId: "r1",
        comment: "Needs better spacing.\nAlso check contrast.",
      }),
    );

    // Second Talk insert appends to existing note without wiping it
    await act(async () => {
      talkField.dispatchEvent(
        new CustomEvent(TALK_INSERT_EVENT, {
          bubbles: true,
          cancelable: true,
          detail: { text: "Header looks clipped." },
        }),
      );
    });
    expect(textarea.value).toBe("Needs better spacing.\nAlso check contrast. Header looks clipped.");
    expect(rpcCall).toHaveBeenCalledWith(
      "datasetReview.saveVerdict",
      expect.objectContaining({
        rowId: "r1",
        comment: "Needs better spacing.\nAlso check contrast. Header looks clipped.",
      }),
    );

    // Send feedback button calls datasetReview.sendFeedback
    await act(async () => {
      $("[data-testid='send-feedback']")!.click();
    });
    expect(rpcCall).toHaveBeenCalledWith("datasetReview.sendFeedback", {
      reviewId: "rev_0123456789abcdef",
    });
  });

  it("hides candidate image alt text while blind and reveals it after voting", async () => {
    const imgReview = makePairReview({
      id: "rev_1122334455667788",
      blind: true,
      rows: [
        {
          id: "img-1",
          label: "Hero screenshot",
          a: { kind: "image", label: "Model Alpha", assetUrl: "/api/v1/plugins/studio/http/dataset-review/asset?reviewId=rev_1122334455667788&token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          b: { kind: "image", label: "Model Beta", assetUrl: "/api/v1/plugins/studio/http/dataset-review/asset?reviewId=rev_1122334455667788&token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
        },
      ],
    });
    await renderReview(imgReview);

    const imgsBefore = [...host.querySelectorAll("img")].map((img) => img.getAttribute("alt"));
    expect(imgsBefore).toEqual(["Candidate A", "Candidate B"]);

    await act(async () => {
      $("[data-testid='verdict-a']")!.click();
    });
    const imgsAfter = [...host.querySelectorAll("img")].map((img) => img.getAttribute("alt"));
    expect(imgsAfter).toEqual(["Model Alpha", "Model Beta"]);
  });

  it("resizes queue rail, center split, and bottom dock via pointer drag and resets on double-click", async () => {
    await renderReview(makePairReview({ blind: false }));

    const queue = $("[data-testid='review-queue']")!;
    const queueHandle = $("[data-testid='resize-queue-handle']")!;
    expect(queue.style.width).toBe("240px");

    // Drag queue handle +80px -> 320px and persisted
    await act(async () => {
      queueHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 240 }));
    });
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 320 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 320 }));
    });
    expect(queue.style.width).toBe("320px");
    expect(window.localStorage.getItem("bb-studio:dataset-review:queue-width")).toBe("320");

    // Double-click resets queue width to 240px
    await act(async () => {
      queueHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(queue.style.width).toBe("240px");
    expect(window.localStorage.getItem("bb-studio:dataset-review:queue-width")).toBe("240");

    // Drag dock handle upward (-60px) -> increases height from 148px to 208px
    const dock = $("[data-testid='review-dock']")!;
    const dockHandle = $("[data-testid='resize-dock-handle']")!;
    expect(dock.style.height).toBe("148px");

    await act(async () => {
      dockHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientY: 600 }));
    });
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientY: 540 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientY: 540 }));
    });
    expect(dock.style.height).toBe("208px");
    expect(window.localStorage.getItem("bb-studio:dataset-review:dock-height")).toBe("208");

    // Double-click resets dock height to 148px
    await act(async () => {
      dockHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(dock.style.height).toBe("148px");

    // Drag center split handle right (+100px on fallback 1000px container -> 60%)
    const leftPane = $("[data-testid='pair-left-pane']")!;
    const splitHandle = $("[data-testid='resize-split-handle']")!;
    expect(leftPane.style.width).toBe("50%");

    await act(async () => {
      splitHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 500 }));
    });
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 600 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 600 }));
    });
    expect(leftPane.style.width).toBe("60%");

    // Double-click resets split ratio to 50%
    await act(async () => {
      splitHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(leftPane.style.width).toBe("50%");
  });

  it("supports inline image zoom controls, double-click Fit/100% toggle, and Sync zoom in pair mode", async () => {
    const imgReview = makePairReview({
      id: "rev_2233445566778899",
      blind: false,
      rows: [
        {
          id: "img-1",
          label: "Hero screenshot",
          a: { kind: "image", label: "Model A", assetUrl: "/api/a.png" },
          b: { kind: "image", label: "Model B", assetUrl: "/api/b.png" },
        },
      ],
    });
    await renderReview(imgReview);

    // Sync zoom is ON by default in pair mode with images on both sides
    const syncBtn = $("[data-testid='toggle-sync-zoom']")!;
    expect(syncBtn.getAttribute("aria-pressed")).toBe("true");
    expect($("[data-testid='pane-a-zoom-readout']")?.textContent).toBe("Fit");
    expect($("[data-testid='pane-b-zoom-readout']")?.textContent).toBe("Fit");

    // Zoom in on A -> mirrors 125% onto B
    await act(async () => {
      $("[data-testid='pane-a-zoom-in']")!.click();
    });
    expect($("[data-testid='pane-a-zoom-readout']")?.textContent).toBe("125%");
    expect($("[data-testid='pane-b-zoom-readout']")?.textContent).toBe("125%");

    // Zoom out on A -> mirrors 100% onto B
    await act(async () => {
      $("[data-testid='pane-a-zoom-out']")!.click();
    });
    expect($("[data-testid='pane-a-zoom-readout']")?.textContent).toBe("100%");
    expect($("[data-testid='pane-b-zoom-readout']")?.textContent).toBe("100%");

    // Fit button resets both
    await act(async () => {
      $("[data-testid='pane-a-zoom-fit']")!.click();
    });
    expect($("[data-testid='pane-a-zoom-readout']")?.textContent).toBe("Fit");
    expect($("[data-testid='pane-b-zoom-readout']")?.textContent).toBe("Fit");

    // Double-click toggles Fit <-> 100%
    await act(async () => {
      $("[data-testid='pane-a-image-viewport']")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect($("[data-testid='pane-a-zoom-readout']")?.textContent).toBe("100%");
    expect($("[data-testid='pane-b-zoom-readout']")?.textContent).toBe("100%");

    await act(async () => {
      $("[data-testid='pane-a-image-viewport']")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect($("[data-testid='pane-a-zoom-readout']")?.textContent).toBe("Fit");

    // Turn Sync zoom OFF -> zooming A no longer changes B
    await act(async () => {
      syncBtn.click();
    });
    expect(syncBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      $("[data-testid='pane-a-zoom-100']")!.click();
    });
    expect($("[data-testid='pane-a-zoom-readout']")?.textContent).toBe("100%");
    expect($("[data-testid='pane-b-zoom-readout']")?.textContent).toBe("Fit");

    // Maximize2 button opens fullscreen lightbox
    await act(async () => {
      $("[data-testid='pane-a-zoom-lightbox']")!.click();
    });
    expect($("[data-testid='image-lightbox']")).not.toBeNull();
  });

  it("advances to the next unreviewed row when Auto-next is ON and collapses long prompts", async () => {
    const longPrompt =
      "Design a comprehensive responsive dashboard layout with multiple analytics cards, filter toolbars, real-time streaming status indicators, and accessible keyboard navigation across every panel.";
    await renderReview(
      makePairReview({
        blind: false,
        rows: [
          {
            id: "r1",
            label: "First",
            prompt: longPrompt,
            a: { kind: "text", label: "A", text: "A1" },
            b: { kind: "text", label: "B", text: "B1" },
          },
          {
            id: "r2",
            label: "Second",
            prompt: "Short prompt",
            a: { kind: "text", label: "A", text: "A2" },
            b: { kind: "text", label: "B", text: "B2" },
          },
        ],
      }),
    );

    // Long prompt is clamped with a More/Less toggle
    expect($("[data-testid='row-prompt-text']")?.className).toContain("line-clamp-2");
    const promptToggle = $("[data-testid='toggle-prompt']")!;
    expect(promptToggle.textContent).toBe("More");
    await act(async () => {
      promptToggle.click();
    });
    expect($("[data-testid='row-prompt-text']")?.className).not.toContain("line-clamp-2");
    expect(promptToggle.textContent).toBe("Less");

    // Turn Auto-next ON
    const autoNextBtn = $("[data-testid='toggle-auto-next']")!;
    expect(autoNextBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      autoNextBtn.click();
    });
    expect(autoNextBtn.getAttribute("aria-pressed")).toBe("true");
    expect(window.localStorage.getItem("bb-studio:dataset-review:auto-next")).toBe("true");

    // Cast verdict on r1 -> automatically advances to r2
    await act(async () => {
      $("[data-testid='verdict-a']")!.click();
    });
    expect($("[data-testid='row-prompt-text']")?.textContent).toBe("Short prompt");
    expect($("[data-testid='toggle-prompt']")).toBeNull();
  });

  it("ReviewCard opens in a Workbench tab, second pane on Cmd-click, pop-out on Shift-click, and falls back to panel", async () => {
    const review = makePairReview();
    setupDefaultRpc(review);
    const message = { id: "m1", threadId: "thr_1", turnId: null, projectId: null };

    await act(async () => {
      root.render(
        <ReviewCard attributes={{ id: review.id }} source="" message={message} openWorkspaceFile={null} />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const openBtn = $("[data-testid='open-review-btn']")!;
    expect(openBtn).not.toBeNull();

    // Normal click -> opens StudioTab { kind: "review", id } in Workbench
    await act(async () => {
      openBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(navMocks.workbenchOpen).toHaveBeenLastCalledWith(
      { kind: "tab", tab: { id: "studio" }, params: { kind: "review", id: review.id }, title: review.title },
      { focus: true },
    );

    // Cmd-click -> opens in second pane
    await act(async () => {
      openBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(navMocks.workbenchOpen).toHaveBeenLastCalledWith(
      { kind: "tab", tab: { id: "studio" }, params: { kind: "review", id: review.id }, title: review.title },
      { focus: true, pane: "new" },
    );

    // Shift-click -> pops out standalone route in a window
    await act(async () => {
      openBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(navMocks.popOut).toHaveBeenLastCalledWith({
      path: `/plugins/studio/studio/reviews/${review.id}`,
      title: review.title,
    });

    // Workbench declines -> falls back to standalone plugin panel route
    navMocks.workbenchOpen.mockResolvedValueOnce(null);
    await act(async () => {
      openBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(navMocks.toPluginPanel).toHaveBeenLastCalledWith("studio", {
      subPath: `reviews/${review.id}`,
    });
  });
});
