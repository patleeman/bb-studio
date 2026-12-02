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
  open: vi.fn(async (_link: string, _options: unknown) => ({ via: "relay" }) as unknown),
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  Markdown: ({ content }: { content: string }) => <div data-markdown>{content}</div>,
  useRealtime: () => {},
}));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../ui/live", () => ({
  useCall: () => state.call,
  useLive: () => ({ data: state.overview, error: null, loading: false, refresh: state.refresh }),
}));
vi.mock("../../links/open", () => ({ useOpenLink: () => state.open }));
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
const { cardContent } = await import("./CustomCard");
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
  const props = { onAct: vi.fn(), onEdit: vi.fn(), onSnooze: vi.fn(), onPickTime: vi.fn(), onDone: vi.fn(), onWontDo: vi.fn(), onFeedback: vi.fn(), onOpen: vi.fn(), ...handlers };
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

  it("sends the recommended option shown chosen when the user answers without touching it", () => {
    const { onAct } = card(feedItem("decision"));
    expect(container.querySelectorAll<HTMLInputElement>("input[type=radio]")[0]!.checked).toBe(true);
    click($("[data-testid=feed-primary]"));
    expect(onAct).toHaveBeenCalledWith("answer", { choice: "bullets" });
  });

  it("keeps Answer off until a decision has a choice, and Something else has words", () => {
    const item = feedItem("decision");
    const { onAct } = card({ ...item, payload: { ...item.payload, recommended: undefined } });
    const answer = $<HTMLButtonElement>("[data-testid=feed-primary]")!;
    expect(answer.disabled).toBe(true);
    const radios = container.querySelectorAll<HTMLInputElement>("input[type=radio]");
    click(radios[radios.length - 1]!);
    expect(answer.disabled).toBe(true);
    click(radios[1]!);
    expect(answer.disabled).toBe(false);
    click(answer);
    expect(onAct).toHaveBeenCalledWith("answer", { choice: "prose" });
  });

  it("drops a failed note once the user picks again", () => {
    card(feedItem("decision", { outcome: { ok: false, note: "Your answer came through without a chosen option.", at: 5 } }));
    expect($("[data-testid=feed-failed]")).not.toBeNull();
    click(container.querySelectorAll("input[type=radio]")[1]!);
    expect($("[data-testid=feed-failed]")).toBeNull();
    expect($("[data-testid=feed-primary]")?.textContent).toBe("Answer");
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

  it("a link primary (an event's call link) opens on this device and marks the item done, without the publisher", () => {
    const { onAct, onOpen, onDone } = card(feedItem("event", { primary: { id: "join", label: "Join", href: "https://meet.example.com/abc" }, secondary: [{ id: "agenda", label: "Agenda", href: "https://docs.example.com/a" }] }));
    click($("[data-testid=feed-primary]"));
    expect(onOpen).toHaveBeenCalledWith("https://meet.example.com/abc", "Join");
    expect(onDone).toHaveBeenCalledTimes(1);
    // A link secondary only opens.
    click([...document.querySelectorAll("button")].find((b) => b.textContent === "Agenda")!);
    expect(onOpen).toHaveBeenLastCalledWith("https://docs.example.com/a", "Agenda");
    expect(onDone).toHaveBeenCalledTimes(1);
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

  it("offers Try again when the publisher is gone (its thread may be back)", () => {
    const { onAct } = card(feedItem("email", { outcome: { ok: false, note: "Publisher is gone.", at: 1, gone: true } }));
    expect($("[data-testid=feed-failed]")?.textContent).toBe("Publisher is gone.");
    expect($("[data-testid=feed-primary]")?.textContent).toBe("Try again: Send");
    expect($<HTMLButtonElement>("[data-testid=feed-done]")?.disabled).toBe(false);
    click($("[data-testid=feed-primary]"));
    expect(onAct).toHaveBeenCalledWith("send", {});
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

describe("custom HTML card", () => {
  const html = (markup: string) => feedItem("custom", { payload: { card: { type: "html", html: markup } } });

  it("draws the allowlist as plain elements, with no frame", () => {
    card(html("<h2>Arrives Thu</h2><p><strong>10 AM</strong> to <em>2 PM</em></p><ul><li>Sign</li></ul><table><tbody><tr><td colspan=\"2\">Box</td></tr></tbody></table><img alt=\"box\" src=\"data:image/png;base64,AAAA\">"));
    expect($("iframe")).toBeNull();
    const body = $("[data-testid=feed-custom-html]")!;
    expect(body.querySelector("h2")?.textContent).toBe("Arrives Thu");
    expect(body.querySelector("strong")?.textContent).toBe("10 AM");
    expect(body.querySelector("td")?.getAttribute("colspan")).toBe("2");
    expect(body.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    expect($("[data-testid=feed-custom-dropped]")).toBeNull();
  });

  it.each([
    ["script", "<p>ok</p><script>location='https://evil.example/'</script>"],
    ["style element", "<style>@import url(https://evil.example/x.css)</style><p>ok</p>"],
    ["svg SMIL link", '<svg><a><animate attributeName="href" to="https://evil.example/leak" begin="0s"/><rect width="9" height="9"/></a></svg><p>ok</p>'],
    ["math", "<math><style>x</style></math><p>ok</p>"],
    ["link", '<p>ok <a href="https://evil.example/">here</a></p>'],
    ["attribute", '<p style="background:u\\72 l(https://evil.example/)" onclick="x()">ok</p>'],
    ["outside image", '<img src="https://evil.example/pixel.png"><p>ok</p>'],
    ["srcset", '<img src="data:image/png;base64,AAAA" srcset="data:image/png;base64,AAAA 1x, https://evil.example/x 2x"><p>ok</p>'],
    ["form", '<form action="https://evil.example/"><input name="q"></form><p>ok</p>'],
    ["iframe", '<iframe src="https://evil.example/"></iframe><p>ok</p>'],
    ["meta refresh", '<meta http-equiv="refresh" content="0;url=https://evil.example/"><p>ok</p>'],
  ])("drops a %s and says so, with the summary", (_name, markup) => {
    card(html(markup));
    const shown = $("[data-testid=feed-custom-html]")!.innerHTML;
    expect(shown).not.toMatch(/evil\.example|<script|<style|<svg|<math|<a |href=|onclick|srcset|<form|<iframe|<meta|style=/i);
    expect(shown).toContain("ok");
    expect($("[data-testid=feed-custom-dropped]")?.textContent).toContain(feedItem("custom").summary);
  });

  it("keeps an unknown element's text but drops the element", () => {
    const { nodes, dropped } = cardContent("<div><span>Hello</span></div>");
    expect(dropped).toBe(true);
    expect(nodes).toEqual(["Hello"]);
  });
});

describe("mini app card", () => {
  it("shows the summary and opens the app in a Workbench tab, without running it", () => {
    const { onOpen } = card(feedItem("custom", { payload: { card: { type: "mini", miniId: "mini_0123456789abcdef" } } }));
    expect($("iframe")).toBeNull();
    expect($("[data-testid=feed-custom-mini]")?.textContent).toContain(feedItem("custom").summary);
    click($("[data-testid=feed-custom-open]"));
    expect(onOpen).toHaveBeenCalledWith("/plugins/studio/studio/minis/mini_0123456789abcdef", "App");
  });
});

describe("keyboard", () => {
  const event = (init: Partial<KeyboardEvent>) => ({ key: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: document.body, isComposing: false, defaultPrevented: false, ...init }) as KeyboardEvent;
  it("maps J/K, ⌘↵, S, E, W and R, and leaves typing alone", () => {
    expect(feedKey(event({ key: "j" }))).toBe("next");
    expect(feedKey(event({ key: "k" }))).toBe("previous");
    expect(feedKey(event({ key: "Enter", metaKey: true }))).toBe("primary");
    expect(feedKey(event({ key: "s" }))).toBe("snooze");
    expect(feedKey(event({ key: "e" }))).toBe("done");
    expect(feedKey(event({ key: "w" }))).toBe("wontdo");
    expect(feedKey(event({ key: "W", shiftKey: true }))).toBe("wontdo");
    expect(feedKey(event({ key: "r" }))).toBe("reply");
    // ⌘W stays the app's (close the tab).
    expect(feedKey(event({ key: "w", metaKey: true }))).toBeNull();
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    expect(feedKey(event({ key: "e", target: textarea }))).toBeNull();
    expect(feedKey(event({ key: "w", target: textarea }))).toBeNull();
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

  it("W asks Won't do's optional reason; Enter sends it, with an Undo toast", async () => {
    state.overview = overview([feedItem("email"), feedItem("event")]);
    render(<FeedPage />);
    key({ key: "w" });
    const input = $<HTMLInputElement>("[data-testid=feed-wont-do-form] input")!;
    expect(document.activeElement).toBe(input);
    expect(input.maxLength).toBe(200);
    // Typing a w in the reason doesn't start Won't do again, or anything else.
    key({ key: "w" }, input);
    type(input, "  Not mine to answer ");
    click($("[data-testid=feed-wont-do-send]"));
    expect(state.call).toHaveBeenCalledWith("feed.wontDo", { id: "fd_email", reason: "Not mine to answer" });
    expect(state.call).not.toHaveBeenCalledWith("feed.done", expect.anything());
    expect($("[data-testid=feed-toast]")?.textContent).toContain("Won't do");
    expect($("[data-testid=feed-card]")?.getAttribute("data-item")).toBe("fd_event");
    await act(async () => { [...container.querySelectorAll("[data-testid=feed-toast] button")].find((button) => button.textContent === "Undo")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(state.call).toHaveBeenCalledWith("feed.reopen", { id: "fd_email" });
  });

  it("Won't do sends no reason when none is typed, and Escape cancels it", () => {
    state.overview = overview([feedItem("task")]);
    render(<FeedPage />);
    click($("[data-testid=feed-wont-do]"));
    key({ key: "Escape" }, $("[data-testid=feed-wont-do-form] input")!);
    expect($("[data-testid=feed-wont-do-form]")).toBeNull();
    click($("[data-testid=feed-wont-do]"));
    click($("[data-testid=feed-wont-do-send]"));
    expect(state.call).toHaveBeenCalledWith("feed.wontDo", { id: "fd_task" });
  });

  it("a primary that is the item's finish stands in Done's place: no Done button, and E runs it", () => {
    state.overview = overview([feedItem("task", { primary: { id: "handled", label: "Handled", finishes: true } })]);
    render(<FeedPage />);
    expect($("[data-testid=feed-done]")).toBeNull();
    expect($("[data-testid=feed-primary]")?.textContent).toBe("Handled");
    expect($("[data-testid=feed-wont-do]")).not.toBeNull();
    key({ key: "e" });
    expect(state.call).toHaveBeenCalledWith("feed.act", { id: "fd_task", actionId: "handled", edits: {} });
    expect(state.call).not.toHaveBeenCalledWith("feed.done", expect.anything());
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
    expect(state.open).toHaveBeenCalledWith("https://mail.example.com/t/1", { source: "botPage", title: "Open thread" });
  });

  it("won't open a link that isn't http(s) or an app path, even from an old item", () => {
    state.overview = overview([feedItem("email", { link: { label: "Open thread", href: "javascript:alert(1)" } })]);
    render(<FeedPage />);
    click($("[data-testid=feed-link]"));
    expect(state.open).not.toHaveBeenCalled();
    expect($("[role=alert]")?.textContent).toContain("isn't an http(s) link or an app path");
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
