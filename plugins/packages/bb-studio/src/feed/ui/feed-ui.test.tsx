// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FEED_KINDS, type FeedItem } from "../contract";
import { feedItem } from "../test/items";

const state = vi.hoisted(() => ({
  overview: null as unknown,
  call: vi.fn(async (_method: string, _input: unknown) => ({ probation: false }) as unknown),
  refresh: vi.fn(),
  open: vi.fn(),
  miniCall: vi.fn(async (_method: string, _input: unknown) => ({ mini: { versionId: "ver_1", name: "Tracker" } }) as unknown),
  rpc: { call: (method: string, input: unknown) => state.miniCall(method, input) },
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  Markdown: ({ content }: { content: string }) => <div data-markdown>{content}</div>,
  useRealtime: () => {},
  useRpc: () => state.rpc,
}));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../ui/live", () => ({
  useCall: () => state.call,
  useLive: () => ({ data: state.overview, error: null, loading: false, refresh: state.refresh }),
}));
vi.mock("../../ui/studio-open", () => ({ useStudioOpen: () => state.open, linkRef: (href: string) => (href.startsWith("http") ? { url: href } : { href }) }));
vi.mock("../../ui/bot-page", () => ({ BotPageLayout: ({ children, testId }: { children?: ReactNode; testId?: string }) => <div data-testid={testId}>{children}</div> }));
vi.mock("../../kit/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children, open }: { children?: ReactNode; open?: boolean }) => <div data-open={open ? "" : undefined}>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div data-testid="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect, ...rest }: { children?: ReactNode; onSelect?: () => void }) => <button type="button" {...rest} onClick={onSelect}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));

const { FeedCard } = await import("./FeedCard");
const { default: FeedPage, greeting, readyLine } = await import("./FeedPage");
const { customCardDocument, cardEdits, CUSTOM_CARD_CSP, fromCardFrame, miniCardRelay, sanitizeCardHtml } = await import("./CustomCard");
const { feedKey, moveFocus, focusAfterLeaving } = await import("./keys");
const { snoozeChoices } = await import("./snooze");

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  state.call.mockClear(); state.refresh.mockClear(); state.open.mockClear();
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const render = (node: ReactNode) => act(() => root.render(node));
const $ = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const click = (element: Element | null) => act(() => { (element as HTMLElement).click(); });
const type = (element: HTMLTextAreaElement | HTMLInputElement, value: string) => act(() => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (init: KeyboardEventInit, target: EventTarget = window) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

function card(item: FeedItem, handlers: Partial<Parameters<typeof FeedCard>[0]> = {}) {
  const props = { onAct: vi.fn(), onEdit: vi.fn(), onSnooze: vi.fn(), onPickTime: vi.fn(), onDone: vi.fn(), onFeedback: vi.fn(), onOpen: vi.fn(), ...handlers };
  render(<FeedCard item={item} now={Date.UTC(2026, 11, 1, 15)} {...props} />);
  return props;
}

describe("renderers", () => {
  it.each(FEED_KINDS)("draws %s in the frame with its source line and actions", (kind) => {
    const item = feedItem(kind);
    card(item);
    expect($("[data-testid=feed-card]")?.getAttribute("data-kind")).toBe(kind);
    expect($("[data-testid=feed-source]")?.textContent).toContain("Inbox sweep");
    expect($("[data-testid=feed-title]")?.textContent).toBe(item.title);
    expect($("[data-testid=feed-primary]")?.textContent).toBe(item.primary.label);
    expect($("[data-testid=feed-done]")?.textContent).toBe(item.doneLabel ?? "Done");
    expect($("[data-testid=feed-fallback]")).toBeNull();
  });

  it("draws kind details", () => {
    card(feedItem("email"));
    expect(container.textContent).toContain("Renewal questions for next year");
    expect(container.textContent).toContain("2 earlier messages");
    card(feedItem("event"));
    expect($("[data-testid=feed-conflict]")?.textContent).toContain("Dentist");
    card(feedItem("diff"));
    expect($("[data-testid=feed-diff]")?.textContent).toContain("Open");
    card(feedItem("decision"));
    expect(container.textContent).toContain("Recommended");
  });

  it("falls back to the summary when the payload can't be drawn", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    card(feedItem("email", { payload: { nothing: true } }));
    expect($("[data-testid=feed-fallback]")?.textContent).toBe(feedItem("email").summary);
  });

  it("edits the draft in place and sends the edits with the primary action", () => {
    const { onAct } = card(feedItem("email"));
    click($("[data-testid=feed-draft] button"));
    type($<HTMLTextAreaElement>("[data-testid=feed-draft] textarea")!, "Yes to all three. Talk Friday.");
    click($("[data-testid=feed-primary]"));
    expect(onAct).toHaveBeenCalledWith("send", { "draft.body": "Yes to all three. Talk Friday." });
  });

  it("keeps the draft open after it loses focus, so the actions row doesn't move under the pointer", () => {
    card(feedItem("email"));
    click($("[data-testid=feed-draft] button"));
    const textarea = $<HTMLTextAreaElement>("[data-testid=feed-draft] textarea")!;
    act(() => { textarea.dispatchEvent(new FocusEvent("blur", { bubbles: true })); textarea.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect($("[data-testid=feed-draft] textarea")).not.toBeNull();
  });

  it("sends a decision's choice", () => {
    const { onAct } = card(feedItem("decision"));
    click(container.querySelectorAll("input[type=radio]")[1]!);
    click($("[data-testid=feed-primary]"));
    expect(onAct).toHaveBeenCalledWith("answer", { choice: "prose" });
  });

  it("undoes one digest entry", () => {
    const { onAct } = card(feedItem("digest"));
    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Undo")!);
    expect(onAct).toHaveBeenCalledWith("undo", { entry: "e1" });
  });

  it("opens links and the deep view instead of sending them", () => {
    const { onAct, onOpen } = card(feedItem("email"));
    click($("[data-testid=feed-link]"));
    expect(onOpen).toHaveBeenCalledWith("https://mail.example.com/t/1", "Open thread");
    expect(onAct).not.toHaveBeenCalled();
  });

  it("shows Working… and a failure note", () => {
    card(feedItem("email", { working: { actionId: "send", at: 1 } }));
    expect($<HTMLButtonElement>("[data-testid=feed-primary]")?.textContent).toBe("Working…");
    expect($<HTMLButtonElement>("[data-testid=feed-primary]")?.disabled).toBe(true);
    // A stuck item can still be snoozed or closed.
    expect($<HTMLButtonElement>("[data-testid=feed-done]")?.disabled).toBe(false);
    expect($<HTMLButtonElement>("[data-testid=feed-snooze]")?.disabled).toBe(false);
    card(feedItem("email", { outcome: { ok: false, note: "Mail refused the address", at: 1 } }));
    expect($("[data-testid=feed-failed]")?.textContent).toBe("Mail refused the address");
    expect($("[data-testid=feed-primary]")?.textContent).toBe("Try again: Send");
  });

  it("asks what was off on 👎, then folds with Undo", () => {
    const { onFeedback } = card(feedItem("email"));
    click($("[data-testid=feed-down]"));
    click([...container.querySelectorAll("[data-testid=feed-down-form] button")].find((button) => button.textContent === "Wrong draft")!);
    click($("[data-testid=feed-down-send]"));
    expect(onFeedback).toHaveBeenCalledWith("down", "draft", undefined);
    card(feedItem("email", { feedback: "down" }));
    expect($("[data-folded]")).not.toBeNull();
  });

  it("offers the snooze choices", () => {
    const { onSnooze, onPickTime } = card(feedItem("email"));
    click($("[data-testid=feed-snooze-tomorrow]"));
    expect(onSnooze).toHaveBeenCalledTimes(1);
    click($("[data-testid=feed-snooze-pick]"));
    expect(onPickTime).toHaveBeenCalled();
  });
});

describe("custom card", () => {
  it("is static: no scripts in its sandbox, and a CSP that loads nothing and blocks base and forms", () => {
    card(feedItem("custom"));
    const frame = $<HTMLIFrameElement>("[data-testid=feed-custom-frame]")!;
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(customCardDocument("<b>x</b>")).toContain(`content="${CUSTOM_CARD_CSP}"`);
    for (const rule of ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'"]) expect(CUSTOM_CARD_CSP).toContain(rule);
    expect(CUSTOM_CARD_CSP).not.toMatch(/script-src|connect-src|https?:/);
  });

  it("cleans the HTML of everything that runs, loads or navigates", () => {
    const html = sanitizeCardHtml(`<b onclick="x()">Thu</b><script>location="https://evil.example/"</script>
      <meta http-equiv="refresh" content="0;url=https://evil.example/"><base href="https://evil.example/">
      <a href="https://evil.example/?d=1" target="_top">track</a><form action="https://evil.example/"><input name="q"></form>
      <img src="https://evil.example/pixel.png"><img src="data:image/png;base64,AAAA"><iframe src="https://evil.example/"></iframe>
      <p style="background:url(https://evil.example/x)">styled</p>`);
    expect(html).toContain("<b>Thu</b>");
    expect(html).toContain("track");
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).not.toMatch(/evil\.example|<script|<meta|<base|<form|<iframe|onclick|href=|target=/i);
  });

  it("takes only plain edit objects from a card, never prototype keys, cycles or BigInt", () => {
    expect(cardEdits({ slot: "10-12" })).toEqual({ slot: "10-12" });
    expect(cardEdits(JSON.parse('{"__proto__":{"admin":true},"slot":"a"}'))).toEqual({ slot: "a" });
    const cycle: Record<string, unknown> = { a: 1 };
    cycle.self = cycle;
    expect(cardEdits(cycle)).toBeNull();
    expect(cardEdits({ big: BigInt(1) })).toBeNull();
    expect(cardEdits([1, 2])).toBeNull();
    expect(cardEdits("text")).toBeNull();
  });

  it("listens only to its own frame, at the sandbox's opaque origin", () => {
    const frame = {} as Window;
    expect(fromCardFrame({ source: frame, origin: "null" }, frame)).toBe(true);
    expect(fromCardFrame({ source: frame, origin: "https://evil.example" }, frame)).toBe(false);
    expect(fromCardFrame({ source: {} as Window, origin: "null" }, frame)).toBe(false);
    expect(fromCardFrame({ source: frame, origin: "null" }, null)).toBe(false);
  });
});

describe("mini app card", () => {
  it("runs the mini's current version in card mode, sandboxed", async () => {
    await act(async () => { root.render(<FeedCard item={feedItem("custom", { payload: { card: { type: "mini", miniId: "mini_0123456789abcdef" }, data: { eta: "Thu" } } })} onAct={vi.fn()} onEdit={vi.fn()} onSnooze={vi.fn()} onPickTime={vi.fn()} onDone={vi.fn()} onFeedback={vi.fn()} onOpen={vi.fn()} />); });
    expect(state.miniCall).toHaveBeenCalledWith("minis.get", { id: "mini_0123456789abcdef" });
    const frame = $<HTMLIFrameElement>("[data-testid=feed-custom-mini]")!;
    expect(frame.getAttribute("src")).toMatch(/\/minis\/frame\?mini=mini_0123456789abcdef&version=ver_1&theme=(light|dark)&card=1$/);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("relays edits, size and ready, and refuses every call", () => {
    const message = (data: Record<string, unknown>) => ({ type: "bb-mini", ...data });
    expect(miniCardRelay(message({ op: "ready" }))).toEqual({ kind: "ready" });
    expect(miniCardRelay(message({ op: "size", height: 212.4 }))).toEqual({ kind: "size", height: 212 });
    expect(miniCardRelay(message({ op: "emit", name: "feed-edits", data: { slot: "10-12" } }))).toEqual({ kind: "edits", edits: { slot: "10-12" } });
    expect(miniCardRelay(message({ op: "emit", name: "other", data: {} }))).toBeNull();
    for (const method of ["fetch", "db.insert", "bb.open", "bb.threads.list"]) expect(miniCardRelay(message({ op: "call", id: 7, method, params: {} }))).toMatchObject({ kind: "refuse", id: 7 });
    for (const op of ["save", "send", "expose"]) expect(miniCardRelay(message({ op, state: {}, label: "x", data: {}, actions: ["go"] }))).toBeNull();
    expect(miniCardRelay({ type: "other", op: "ready" })).toBeNull();
  });

  it("says when the app is gone", async () => {
    state.miniCall.mockResolvedValueOnce({ mini: null });
    await act(async () => { root.render(<FeedCard item={feedItem("custom", { payload: { card: { type: "mini", miniId: "mini_0123456789abcdef" } } })} onAct={vi.fn()} onEdit={vi.fn()} onSnooze={vi.fn()} onPickTime={vi.fn()} onDone={vi.fn()} onFeedback={vi.fn()} onOpen={vi.fn()} />); });
    expect($("[data-testid=feed-custom-missing]")).not.toBeNull();
  });
});

describe("keyboard", () => {
  const event = (init: Partial<KeyboardEvent>) => ({ key: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: document.body, isComposing: false, defaultPrevented: false, ...init }) as KeyboardEvent;
  it("maps J/K, ⌘↵, S and E, and leaves typing alone", () => {
    expect(feedKey(event({ key: "j" }))).toBe("next");
    expect(feedKey(event({ key: "k" }))).toBe("previous");
    expect(feedKey(event({ key: "Enter", metaKey: true }))).toBe("primary");
    expect(feedKey(event({ key: "s" }))).toBe("snooze");
    expect(feedKey(event({ key: "e" }))).toBe("done");
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    expect(feedKey(event({ key: "e", target: textarea }))).toBeNull();
    expect(feedKey(event({ key: "Enter", metaKey: true, target: textarea }))).toBe("primary");
    textarea.remove();
  });

  it("moves and leaves focus within the list", () => {
    expect(moveFocus(["a", "b", "c"], "a", "next")).toBe("b");
    expect(moveFocus(["a", "b", "c"], "c", "next")).toBe("c");
    expect(moveFocus(["a", "b", "c"], "a", "previous")).toBe("a");
    expect(focusAfterLeaving(["a", "b", "c"], "b")).toBe("c");
    expect(focusAfterLeaving(["a", "b", "c"], "c")).toBe("b");
  });
});

describe("snooze choices", () => {
  it("hides This evening from 6 PM", () => {
    const afternoon = new Date(2026, 11, 1, 14, 10).getTime();
    expect(snoozeChoices(afternoon).map((choice) => choice.id)).toEqual(["later", "evening", "tomorrow", "week"]);
    const evening = new Date(2026, 11, 1, 18, 30).getTime();
    expect(snoozeChoices(evening).map((choice) => choice.id)).toEqual(["later", "tomorrow", "week"]);
    const late = new Date(2026, 11, 1, 22, 0).getTime();
    expect(snoozeChoices(late).map((choice) => choice.id)).toEqual(["tomorrow", "week"]);
    const tomorrow = snoozeChoices(afternoon).find((choice) => choice.id === "tomorrow")!;
    expect(new Date(tomorrow.until).getHours()).toBe(9);
    expect(new Date(snoozeChoices(afternoon).find((choice) => choice.id === "week")!.until).getDay()).toBe(1);
  });
});

describe("FeedPage", () => {
  const overview = (items: FeedItem[], extra: Record<string, unknown> = {}) => ({ botId: "bot_main", items, held: [], snoozed: [], doneToday: 0, ...extra });

  it("lists items, focuses the first, and moves with J/K", () => {
    state.overview = overview([feedItem("email"), feedItem("event"), feedItem("task")]);
    render(<FeedPage />);
    expect(container.textContent).toContain(readyLine(3));
    expect(container.textContent).toContain(greeting(Date.now()));
    expect($("[data-testid=feed-card]")?.getAttribute("data-item")).toBe("fd_email");
    expect($("[data-testid=feed-peek]")?.textContent).toContain(feedItem("event").title);
    key({ key: "j" });
    expect($("[data-testid=feed-card]")?.getAttribute("data-item")).toBe("fd_event");
    key({ key: "k" });
    expect($("[data-testid=feed-card]")?.getAttribute("data-item")).toBe("fd_email");
  });

  it("⌘↵ sends the primary action with the edits; E is Done with an Undo toast", async () => {
    state.overview = overview([feedItem("email"), feedItem("event")]);
    render(<FeedPage />);
    key({ key: "Enter", metaKey: true });
    expect(state.call).toHaveBeenCalledWith("feed.act", { id: "fd_email", actionId: "send", edits: {} });
    key({ key: "e" });
    expect(state.call).toHaveBeenCalledWith("feed.done", { id: "fd_email" });
    expect($("[data-testid=feed-toast]")?.textContent).toContain("Done");
    expect($("[data-testid=feed-card]")?.getAttribute("data-item")).toBe("fd_event");
    await act(async () => { [...container.querySelectorAll("[data-testid=feed-toast] button")].find((button) => button.textContent === "Undo")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(state.call).toHaveBeenCalledWith("feed.reopen", { id: "fd_email" });
  });

  it("⌘↵ asks for an action's confirm, like its button", () => {
    state.overview = overview([feedItem("text", { primary: { id: "approve", label: "Approve", confirm: "Refund $40?" } })]);
    render(<FeedPage />);
    const confirm = vi.fn(() => false);
    window.confirm = confirm;
    key({ key: "Enter", metaKey: true });
    expect(confirm).toHaveBeenCalledWith("Refund $40?");
    expect(state.call).not.toHaveBeenCalledWith("feed.act", expect.anything());
    confirm.mockReturnValue(true);
    key({ key: "Enter", metaKey: true });
    expect(state.call).toHaveBeenCalledWith("feed.act", { id: "fd_text", actionId: "approve", edits: {} });
  });

  it("⌘↵ does nothing while the item is working", () => {
    state.overview = overview([feedItem("email", { working: { actionId: "send", at: 1 } })]);
    render(<FeedPage />);
    key({ key: "Enter", metaKey: true });
    expect(state.call).not.toHaveBeenCalledWith("feed.act", expect.anything());
  });

  it("leaves the arrows to the open Snooze menu", () => {
    state.overview = overview([feedItem("email"), feedItem("event")]);
    render(<FeedPage />);
    key({ key: "s" });
    key({ key: "ArrowDown" });
    expect($("[data-testid=feed-card]")?.getAttribute("data-item")).toBe("fd_email");
  });

  it("S opens the Snooze menu; single keys don't fire while typing", () => {
    state.overview = overview([feedItem("email")]);
    render(<FeedPage />);
    key({ key: "s" });
    expect($("[data-open]")).not.toBeNull();
    click($("[data-testid=feed-draft] button"));
    const textarea = $<HTMLTextAreaElement>("[data-testid=feed-draft] textarea")!;
    key({ key: "e" }, textarea);
    expect(state.call).not.toHaveBeenCalledWith("feed.done", expect.anything());
  });

  it("opens deep views as Workbench tabs", () => {
    state.overview = overview([feedItem("email")]);
    render(<FeedPage />);
    click($("[data-testid=feed-link]"));
    expect(state.open).toHaveBeenCalledWith({ url: "https://mail.example.com/t/1" }, { target: "workbench" });
  });

  it("holds a publisher on probation at the bottom, folded under its name", () => {
    state.overview = overview([feedItem("event")], { held: [{ publisher: { type: "thread", id: "thr_x", title: "Inbox sweep" }, items: [feedItem("email")] }] });
    render(<FeedPage />);
    expect($("[data-testid=feed-held]")?.textContent).toContain("Inbox sweep · 1 held");
    expect(container.textContent).toContain(readyLine(1));
  });

  it("shows the empty state with the snoozed count", () => {
    state.overview = overview([], { doneToday: 7, snoozed: [feedItem("task", { state: "snoozed", snoozeUntil: Date.now() + 3_600_000 })] });
    render(<FeedPage />);
    expect($("[data-testid=feed-empty]")?.textContent).toContain("Nothing needs you.");
    expect(container.textContent).toContain("You cleared 7 today.");
    expect(container.textContent).toContain("1 snoozed");
  });
});
