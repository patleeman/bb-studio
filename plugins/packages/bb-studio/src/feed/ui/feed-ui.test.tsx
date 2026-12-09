// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FEED_KINDS, type FeedItem } from "../contract";
import { EXAMPLES, feedItem } from "../test/items";
import { LONG_BRIEF } from "../test/brief";
import { STATUS_UPDATE } from "../test/update";
import { FEED_HTML_CSS } from "../html-style";
import { detail, itemLine } from "./home-format";

const state = vi.hoisted(() => ({
  overview: null as unknown,
  spaces: null as unknown,
  liveCalls: [] as [string, unknown][],
  answers: {} as Record<string, unknown>,
  call: vi.fn(async (method: string, _input: unknown) => (method in state.answers ? state.answers[method] : { probation: false }) as unknown),
  refresh: vi.fn(),
  open: vi.fn(async (_link: string, _options: unknown) => ({ via: "relay" }) as unknown),
  navigate: vi.fn(),
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  Markdown: ({ content }: { content: string }) => <div data-markdown>{content}</div>,
  useRealtime: () => {},
}));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../ui/live", () => ({
  useCall: () => state.call,
  useLive: (method: string, input?: unknown) => {
    state.liveCalls.push([method, input]);
    return { data: method === "bot_spaces" ? state.spaces : state.overview, error: null, loading: false, refresh: state.refresh };
  },
}));
vi.mock("../../kit/app/index", () => ({ openAppPath: state.navigate, studioPath: (kind: string) => `/studio/${kind}` }));
vi.mock("../../links/open", () => ({ useOpenLink: () => state.open }));
vi.mock("../../ui/bot-page", () => ({ BotPageLayout: ({ children, testId, actions, toolbar }: { children?: ReactNode; testId?: string; actions?: ReactNode; toolbar?: ReactNode }) => <div data-testid={testId}>{actions}{toolbar}{children}</div> }));
vi.mock("../../ask/ui/AskView", () => ({ AskView: ({ id }: { id: string }) => <div data-testid="ask-pane" data-ask={id} data-ask-id={id}><button type="button" data-testid="ask-pane-inner" /></div> }));
vi.mock("../../kit/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children, open }: { children?: ReactNode; open?: boolean }) => <div data-open={open ? "" : undefined}>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div data-testid="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect, ...rest }: { children?: ReactNode; onSelect?: () => void }) => <button type="button" {...rest} onClick={onSelect}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuLabel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuSub: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubTrigger: ({ children, ...rest }: { children?: ReactNode }) => <button type="button" {...rest}>{children}</button>,
  DropdownMenuSubContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

const { FeedCard } = await import("./FeedCard");
const { default: FeedPage } = await import("./FeedPage");
const { homeCommands } = await import("./home-commands");
const { HeadsUp, headsUpText } = await import("./HeadsUp");
const { requestHomeFocus } = await import("./home-focus");
const { homeDay, homeView } = await import("../home");
const { cardContent } = await import("./CustomCard");
const { feedKey, moveFocus, focusAfterLeaving } = await import("./keys");
const { snoozeChoices } = await import("./snooze");

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "?tab=feed");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  // mockReset puts back vi.fn's own implementation, which answers from state.answers.
  state.call.mockReset(); state.refresh.mockClear(); state.open.mockClear(); state.navigate.mockClear();
  state.answers = {};
  state.spaces = null;
  state.liveCalls = [];
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); window.history.replaceState(null, "", "/"); });

const render = (node: ReactNode) => act(() => root.render(node));
const $ = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const click = (element: Element | null) => act(() => { (element as HTMLElement).click(); });
const type = (element: HTMLTextAreaElement | HTMLInputElement, value: string) => act(() => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
// A key goes where the browser sends it: to the focused element, else the body.
const key = (init: KeyboardEventInit, target: EventTarget = document.activeElement ?? document.body) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

function card(item: FeedItem, handlers: Partial<Parameters<typeof FeedCard>[0]> = {}) {
  const props = { onAct: vi.fn(), onEdit: vi.fn(), onSnooze: vi.fn(), onPickTime: vi.fn(), onFeedback: vi.fn(), onOpen: vi.fn(), ...handlers };
  render(<FeedCard item={item} now={Date.UTC(2026, 11, 1, 15)} {...props} />);
  return props;
}

/** The last action a card ran: its id, the edits and the input it asked for. */
const acted = (onAct: unknown) => {
  const call = (onAct as { mock: { calls: [{ id: string }, unknown, unknown][] } }).mock.calls.at(-1);
  return call ? [call[0].id, call[1], call[2]] : null;
};
/** An item published with actions (the kind's defaults unless given), not the older primary. */
const withActions = (kind: FeedItem["kind"], spec: Record<string, unknown> = {}, overrides: Partial<FeedItem> = {}) =>
  feedItem(kind, overrides, { ...EXAMPLES[kind], primary: undefined, secondary: undefined, doneLabel: undefined, ...spec });

describe("renderers", () => {
  it.each(FEED_KINDS)("draws %s in the frame with its source line and actions", (kind) => {
    const item = feedItem(kind);
    card(item);
    expect($("[data-testid=feed-card]")?.getAttribute("data-kind")).toBe(kind);
    expect($("[data-testid=feed-source]")?.textContent).toContain("Inbox sweep");
    expect($("[data-testid=feed-title]")?.textContent).toBe(item.title);
    expect($("[data-testid=feed-primary]")?.textContent).toBe(item.actions[0]!.label);
    expect($("[data-testid=feed-action-done]")?.textContent).toBe(item.doneLabel ?? "Done");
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

  it("says where an email's reply goes when it isn't the sender", () => {
    const base = feedItem("email");
    const payload = (replyTo: { name: string; address: string }[]) => ({ ...base.payload, replyTo });
    card(feedItem("email", { payload: payload([{ name: "ines@example.com", address: "Ines@Example.com" }]) }));
    expect($("[data-testid=feed-reply-to]")).toBeNull();
    card(feedItem("email", { payload: payload([{ name: "renewals@example.com", address: "renewals@example.com" }]) }));
    expect($("[data-testid=feed-reply-to]")?.textContent).toBe("Reply goes to renewals@example.com");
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
    expect(acted(onAct)).toEqual(["send", { "draft.body": "Yes to all three. Talk Friday." }, null]);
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
    expect(acted(onAct)).toEqual(["answer", { choice: "bullets" }, null]);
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
    expect(acted(onAct)).toEqual(["answer", { choice: "prose" }, null]);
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
    expect(acted(onAct)).toEqual(["answer", { choice: "prose" }, null]);
  });

  it("undoes one digest entry", () => {
    const { onAct } = card(feedItem("digest"));
    click([...container.querySelectorAll("button")].find((button) => button.textContent === "Undo")!);
    expect(acted(onAct)).toEqual(["undo", { entry: "e1" }, null]);
  });

  it("opens links and the deep view instead of sending them", () => {
    const { onAct, onOpen } = card(feedItem("email"));
    click($("[data-testid=feed-link]"));
    expect(onOpen).toHaveBeenCalledWith("https://mail.example.com/t/1", "Open thread");
    expect(onAct).not.toHaveBeenCalled();
  });

  it("a link primary (an event's call link) opens on this device and closes the item; a plain link only opens", () => {
    const { onAct, onOpen } = card(feedItem("event", {}, { ...EXAMPLES.event, primary: { id: "join", label: "Join", href: "https://meet.example.com/abc" }, secondary: [{ id: "agenda", label: "Agenda", href: "https://docs.example.com/a" }] }));
    click($("[data-testid=feed-primary]"));
    expect(onOpen).toHaveBeenCalledWith("https://meet.example.com/abc", "Join");
    expect(acted(onAct)).toEqual(["join", {}, null]);
    click($("[data-testid=feed-action-agenda]"));
    expect(onOpen).toHaveBeenLastCalledWith("https://docs.example.com/a", "Agenda");
    expect(onAct).toHaveBeenCalledTimes(1);
  });

  it("shows the first 4 actions, the rest in More with Studio's own last", () => {
    card(withActions("email"));
    const bar = [...$("[data-testid=feed-actions]")!.children].map((child) => child.querySelector("button")?.textContent ?? child.textContent);
    expect(bar.slice(0, 4)).toEqual(["Send reply", "Archive", "Forward", "Snooze"]);
    const more = [...$("[data-testid=feed-more]")!.parentElement!.querySelectorAll("[data-testid=menu] > button")].map((button) => button.textContent);
    expect(more).toEqual(["Mark readM", "Won't replyW"]);
  });

  it("shows an OK primary alone, with Save as page, Snooze and Won't do in More", () => {
    const { onAct } = card(feedItem("brief", { id: "fd_brief" }, { ...LONG_BRIEF, primary: undefined }));
    expect([...$("[data-testid=feed-actions]")!.children].map((child) => child.querySelector("button")?.textContent ?? child.textContent)).toEqual(["OK", "More"]);
    expect($("[data-testid=feed-action-read]")).toBeNull();
    const more = [...$("[data-testid=feed-more]")!.parentElement!.querySelectorAll("[data-testid=menu] > button")].map((button) => button.textContent);
    expect(more).toEqual(["Save as pageP", "Won't doW"]);
    expect($("[data-testid=feed-more-snooze]")).not.toBeNull();
    click($("[data-testid=feed-primary]"));
    expect(acted(onAct)).toEqual(["read", {}, null]);
  });

  const barOf = () => [...$("[data-testid=feed-actions]")!.children].map((child) => child.querySelector("button")?.textContent ?? child.textContent);

  it("keeps a publisher's own primary with OK and the rest beside it", () => {
    card(withActions("text", { actions: [{ id: "approve", label: "Approve", outcome: "approved" }, "read"] }));
    expect(barOf()).toEqual(["Approve", "OK", "Snooze", "Won't do"]);
  });

  it("keeps a task's Complete with Snooze and Won't do beside it", () => {
    card(withActions("task"));
    expect(barOf()).toEqual(["Complete", "Snooze", "Won't do"]);
  });

  it("Forward asks for recipients from the publisher's suggestions, then confirms naming them", () => {
    const { onAct } = card(withActions("email", { payload: { ...EXAMPLES.email.payload, forwardTo: [{ name: "Theo Lind", address: "theo@example.com" }] } }));
    click($("[data-testid=feed-action-forward]"));
    expect($("[data-testid=feed-recipients-next]")?.hasAttribute("disabled")).toBe(true);
    click($("[data-testid=feed-recipient-suggestion]"));
    type($<HTMLInputElement>("[aria-label=Note]")!, "For Friday");
    click($("[data-testid=feed-recipients-next]"));
    expect(onAct).not.toHaveBeenCalled();
    expect($("[data-testid=feed-confirm]")?.textContent).toContain("Forward to Theo Lind?");
    click($("[data-testid=feed-confirm-yes]"));
    expect(acted(onAct)).toEqual(["forward", {}, { forward: { to: [{ name: "Theo Lind", address: "theo@example.com" }], note: "For Friday" } }]);
  });

  it("Forward looks up contacts as you type, after the publisher's suggestions, and stops when the publisher has none", async () => {
    vi.useFakeTimers();
    try {
      const forward = { id: "forward", label: "Forward", type: "script" as const, script: "mail", outcome: "forwarded", key: "f", asks: "recipients" as const };
      const item = withActions("email", { payload: { ...EXAMPLES.email.payload, forwardTo: [{ name: "Theo Lind", address: "theo@example.com" }] } });
      const searches: unknown[] = [];
      state.call.mockImplementation(async (method: string, input: unknown) => {
        if (method !== "feed.recipients.search") return { probation: false };
        searches.push(input);
        return { people: [{ name: "Theo Lind", address: "theo@example.com" }, { name: "Theodora Park", address: "theodora@example.com" }], available: true, note: null };
      });
      const { onAct } = card({ ...item, actions: item.actions.map((action) => (action.id === "forward" ? forward : action)) });
      click($("[data-testid=feed-action-forward]"));
      const field = $<HTMLInputElement>("[aria-label='Recipient address']")!;
      type(field, "t");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      // One letter isn't looked up.
      expect(searches).toEqual([]);
      type(field, "the");
      type(field, "theo");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      // Only the last text, after the pause.
      expect(searches).toEqual([{ id: item.id, actionId: "forward", query: "theo" }]);
      expect([...container.querySelectorAll("[data-testid=feed-recipient-suggestion]")].map((each) => each.textContent)).toEqual(["Theo Lindtheo@example.com"]);
      // The suggestion isn't listed twice; the contact comes after it.
      expect([...container.querySelectorAll("[data-testid=feed-recipient-contact]")].map((each) => each.textContent)).toEqual(["Theodora Parktheodora@example.com"]);
      click($("[data-testid=feed-recipient-contact]"));
      expect($("[data-testid=feed-recipients]")?.textContent).toContain("Theodora Park");
      click($("[data-testid=feed-recipients-next]"));
      expect($("[data-testid=feed-confirm]")?.textContent).toContain("Forward to Theodora Park?");
      click($("[data-testid=feed-confirm-yes]"));
      expect(acted(onAct)).toEqual(["forward", {}, { forward: { to: [{ name: "Theodora Park", address: "theodora@example.com" }] } }]);

      // A publisher with no contacts says so once, and isn't asked again for this panel.
      state.call.mockImplementation(async (method: string, input: unknown) => {
        if (method === "feed.recipients.search") searches.push(input);
        return method === "feed.recipients.search" ? { people: [], available: false, note: "No contacts for this token." } : { probation: false };
      });
      click($("[data-testid=feed-action-forward]"));
      type($<HTMLInputElement>("[aria-label='Recipient address']")!, "sam");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect($("[data-testid=feed-recipients-lookup-note]")?.textContent).toBe("No contacts for this token.");
      const asked = searches.length;
      type($<HTMLInputElement>("[aria-label='Recipient address']")!, "samu");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(searches).toHaveLength(asked);
    } finally {
      vi.useRealTimers();
      state.call.mockImplementation(async () => ({ probation: false }));
    }
  });

  it("Forward keeps the last contacts when the server says busy, and asks once more", async () => {
    vi.useFakeTimers();
    try {
      const forward = { id: "forward", label: "Forward", type: "script" as const, script: "mail", outcome: "forwarded", key: "f", asks: "recipients" as const };
      const item = withActions("email");
      const queries: string[] = [];
      let busy = 0;
      state.call.mockImplementation(async (method: string, input: unknown) => {
        if (method !== "feed.recipients.search") return { probation: false };
        const { query } = input as { query: string };
        queries.push(query);
        if (busy-- > 0) return { people: [], available: true, note: null, busy: true };
        return { people: [{ name: `For ${query}`, address: `${query}@example.com` }], available: true, note: null };
      });
      card({ ...item, actions: item.actions.map((action) => (action.id === "forward" ? forward : action)) });
      click($("[data-testid=feed-action-forward]"));
      const field = $<HTMLInputElement>("[aria-label='Recipient address']")!;
      const contacts = () => [...container.querySelectorAll("[data-testid=feed-recipient-contact]")].map((each) => each.textContent);
      type(field, "th");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(contacts()).toEqual(["For thth@example.com"]);
      // Busy twice for "theo": the last people stay listed, it asks once more after 300 ms, then stops.
      busy = 2;
      type(field, "theo");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(contacts()).toEqual(["For thth@example.com"]);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(queries).toEqual(["th", "theo", "theo"]);
      expect(contacts()).toEqual(["For thth@example.com"]);
      // Busy once: the retry's answer replaces them.
      busy = 1;
      type(field, "theod");
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(contacts()).toEqual(["For thth@example.com"]);
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(queries.slice(3)).toEqual(["theod", "theod"]);
      expect(contacts()).toEqual(["For theodtheod@example.com"]);
    } finally {
      vi.useRealTimers();
      state.call.mockImplementation(async () => ({ probation: false }));
    }
  });

  it("Forward stops adding at 20 people", () => {
    const people = Array.from({ length: 21 }, (_, i) => ({ address: `p${i}@example.com` }));
    card(withActions("email", { payload: { ...EXAMPLES.email.payload, forwardTo: people } }));
    click($("[data-testid=feed-action-forward]"));
    const field = $<HTMLInputElement>("[aria-label='Recipient address']")!;
    for (const each of people) { type(field, each.address); key({ key: "," }, field); }
    expect($("[data-testid=feed-recipients]")?.children).toHaveLength(20);
    expect($("[data-testid=feed-recipients-full]")?.textContent).toBe("Forward to at most 20 people.");
  });

  it("shows Working… and a failure note", () => {
    card(feedItem("email", { working: { actionId: "send", at: 1 } }));
    expect($<HTMLButtonElement>("[data-testid=feed-primary]")?.textContent).toBe("Working…");
    expect($<HTMLButtonElement>("[data-testid=feed-primary]")?.disabled).toBe(true);
    // A stuck item can still be snoozed or closed.
    expect($<HTMLButtonElement>("[data-testid=feed-action-done]")?.disabled).toBe(false);
    expect($<HTMLButtonElement>("[data-testid=feed-snooze]")?.disabled).toBe(false);
    card(feedItem("email", { outcome: { ok: false, note: "Mail refused the address", at: 1 } }));
    expect($("[data-testid=feed-failed]")?.textContent).toBe("Mail refused the address");
    expect($("[data-testid=feed-primary]")?.textContent).toBe("Try again: Send");
  });

  it("offers Try again when the publisher is gone (its thread may be back)", () => {
    const { onAct } = card(feedItem("email", { outcome: { ok: false, note: "Publisher is gone.", at: 1, gone: true } }));
    expect($("[data-testid=feed-failed]")?.textContent).toBe("Publisher is gone.");
    expect($("[data-testid=feed-primary]")?.textContent).toBe("Try again: Send");
    expect($<HTMLButtonElement>("[data-testid=feed-action-done]")?.disabled).toBe(false);
    click($("[data-testid=feed-primary]"));
    expect(acted(onAct)).toEqual(["send", {}, null]);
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
  it("maps J/K, ⌘↵ and S, passes other letters to the card, and leaves typing alone", () => {
    expect(feedKey(event({ key: "j" }))).toBe("next");
    expect(feedKey(event({ key: "k" }))).toBe("previous");
    expect(feedKey(event({ key: "Enter", metaKey: true }))).toBe("primary");
    expect(feedKey(event({ key: "s" }))).toBe("snooze");
    expect(feedKey(event({ key: "e" }))).toEqual({ letter: "e" });
    expect(feedKey(event({ key: "W", shiftKey: true }))).toEqual({ letter: "w" });
    expect(feedKey(event({ key: "1" }))).toBeNull();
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

describe("FeedPage (Home)", () => {
  // Tuesday, Dec 1 2026, 1:48 PM in UTC: the zone the page reads from Intl.
  const NOW = Date.UTC(2026, 11, 1, 13, 48);
  const MIN = 60_000, HOUR = 60 * MIN;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW);
    state.answers["feed.ask.threads"] = { target: { threadId: "thr_main", title: "Main", via: "main" }, threads: [{ threadId: "thr_main", title: "Main", role: "main" }] };
  });

  type Extra = { held?: unknown[]; handled?: unknown[]; filters?: { publisher: { type: "thread" | "plugin"; id: string }; spec: { id: string; name: string; match: Record<string, unknown> }; scopePrefix: null }[] };
  /** feed.home as the server answers it, from the same grouping (src/feed/home.ts). */
  const home = (items: FeedItem[], extra: Extra = {}) => {
    const day = homeDay(NOW, zone);
    const view = homeView({ items, snoozed: [], handled: (extra.handled ?? []) as never, filters: (extra.filters ?? []) as never, now: NOW, day });
    return { botId: "bot_main", now: NOW, day, held: extra.held ?? [], ...view };
  };
  const at = (id: string, hours: number, overrides: Partial<FeedItem> = {}) => withActions("task", { title: id, payload: { text: id, due: NOW + hours * HOUR } }, { id, anchor: { type: "due", at: NOW + hours * HOUR }, ...overrides });
  const mail = (id: string, from: string, overrides: Partial<FeedItem> = {}) => feedItem("email", { id, title: `Mail ${id}`, payload: { ...EXAMPLES.email.payload, from: { name: from, address: "x@example.com" } }, ...overrides });
  const open = () => $("[data-testid=home-pane] [data-testid=feed-card]")?.getAttribute("data-item");
  const focusedId = () => $("[data-testid=feed-row][aria-current=true]")?.getAttribute("data-row");
  const rows = () => [...container.querySelectorAll("[data-testid=feed-row]")].map((row) => row.getAttribute("data-row"));
  const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

  it("lists Now & next (overdue in red, the time, in 12m, the now-line) above the Inbox (sender, unread bold), and J/K move focus across cards", () => {
    state.overview = home([mail("fd_m1", "Ines Varga"), at("fd_late", -20), at("fd_soon", 0.2), mail("fd_m2", "Rui Costa", { unread: false })]);
    render(<FeedPage />);
    expect($("[data-testid=home-list]")?.getAttribute("data-layout")).toBe("stream");
    expect($("[data-testid=home-pane]")).toBeNull();
    expect(rows()).toEqual(["fd_late", "fd_soon", "fd_m1", "fd_m2"]);
    const next = $("[data-testid=home-next]")!;
    expect(next.textContent).toContain("Overdue");
    expect(next.textContent).toContain("in 12m");
    expect($("[data-testid=home-now-line]")).not.toBeNull();
    expect($("[data-testid=home-day]")?.textContent).toBe("Tuesday, Dec 1");
    const inbox = $("[data-row=fd_m1]")!;
    expect(inbox.textContent).toContain("Ines Varga");
    expect(inbox.hasAttribute("data-unread")).toBe(true);
    expect($("[data-row=fd_m2]")!.hasAttribute("data-unread")).toBe(false);
    expect(focusedId()).toBe("fd_late");
    key({ key: "j" });
    key({ key: "j" });
    expect(focusedId()).toBe("fd_m1");
    key({ key: "k" });
    expect(focusedId()).toBe("fd_soon");
    // ↵ expands the focused card into the detail pane; Esc closes back to the stream.
    key({ key: "Enter" });
    expect(open()).toBe("fd_soon");
    expect($("[data-testid=home-list]")?.getAttribute("data-layout")).toBe("split");
    key({ key: "Escape" });
    expect($("[data-testid=home-pane]")).toBeNull();
    expect(focusedId()).toBe("fd_soon");
  });

  it("renders compact inline triage cards (body preview, draft snippet, brief section tags, inline actions without expanding)", () => {
    const emailWithDraft = withActions("email", {}, { id: "fd_draft_mail", botId: "bot_a", title: "Thursday sync" });
    const brief = feedItem("brief", { id: "fd_brief", botId: "bot_b" }, { ...LONG_BRIEF, primary: undefined });
    state.spaces = {
      bots: [
        { id: "bot_a", name: "Chief of Staff", avatar: "⚡", shape: null, color: null, needsYou: false },
        { id: "bot_b", name: "Pip", avatar: "★", shape: null, color: null, needsYou: false },
      ],
      currentBotId: "bot_a",
    };
    state.overview = home([emailWithDraft, brief]);
    render(<FeedPage />);

    // Stream starts centered with no detail pane open.
    expect($("[data-testid=home-pane]")).toBeNull();

    // Email card shows bot badge, status tag, clamped body preview, and quoted draft snippet.
    const mailCard = $("[data-row=fd_draft_mail]")!;
    expect(mailCard.querySelector("[data-testid=triage-bot-badge]")?.textContent).toBe("Chief of Staff");
    expect(mailCard.textContent).toContain("Reply drafted");
    expect(mailCard.querySelector("[data-testid=triage-body]")?.className).toContain("line-clamp-3");
    expect(mailCard.querySelector("[data-testid=triage-draft]")?.textContent).toContain("Draft:");
    expect(mailCard.querySelector("[data-testid=triage-draft]")?.textContent).toContain("Hi Ines");

    // Brief card shows compact section count pills instead of dumping all 14 items into the stream.
    const briefCard = $("[data-row=fd_brief]")!;
    expect(briefCard.querySelector("[data-testid=triage-bot-badge]")?.textContent).toBe("Pip");
    expect(briefCard.textContent).not.toContain("**");
    const tags = [...briefCard.querySelectorAll("[data-testid=triage-brief-tag]")].map((el) => el.textContent);
    expect(tags).toEqual(["AI labs · 4", "Abroad · 3", "Policy · 2", "Security · 2", "Markets · 2", "Outside my lane · 1"]);
    expect(container.querySelectorAll("[data-testid=feed-brief-item]")).toHaveLength(0);

    // Inline primary action executes right from the card without opening the detail pane.
    click(briefCard.querySelector("[data-testid=feed-primary]"));
    expect(state.call).toHaveBeenCalledWith("feed.act", { id: "fd_brief", actionId: "read", edits: {} });
    expect($("[data-testid=home-pane]")).toBeNull();

    // Inline snooze executes right from the card without opening the detail pane.
    click(mailCard.querySelector("[data-testid=feed-snooze-tomorrow]"));
    expect(state.call).toHaveBeenCalledWith("feed.snooze", expect.objectContaining({ id: "fd_draft_mail" }));
    expect($("[data-testid=home-pane]")).toBeNull();

    // Clicking the brief card body expands the full 14-item brief in the detail pane.
    click(briefCard);
    expect($("[data-testid=home-pane] [data-testid=feed-brief]")).not.toBeNull();
    expect($("[data-testid=home-pane]")!.querySelectorAll("[data-testid=feed-brief-item]")).toHaveLength(14);
    click($("[data-testid=home-pane-close]"));
    expect($("[data-testid=home-pane]")).toBeNull();
  });

  it("marks the expanded item read at once on ↵, and after a moment when navigating in detail", async () => {
    state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
    render(<FeedPage />);
    key({ key: "Enter" });
    expect(open()).toBe("fd_m1");
    expect(state.call).toHaveBeenCalledWith("feed.read", { id: "fd_m1" });
    key({ key: "j" });
    expect(open()).toBe("fd_m2");
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(state.call).toHaveBeenCalledWith("feed.read", { id: "fd_m2" });
  });

  it("shows 4 of today's rows, then N more today in place, and Tomorrow N › opens tomorrow's", () => {
    state.overview = home([at("fd_a", 1), at("fd_b", 2), at("fd_c", 3), at("fd_d", 4), at("fd_e", 5), at("fd_t", 24)]);
    render(<FeedPage />);
    expect(rows()).toEqual(["fd_a", "fd_b", "fd_c", "fd_d"]);
    expect($("[data-testid=home-more-today]")?.textContent).toBe("1 more today");
    expect($("[data-testid=home-tomorrow]")?.textContent).toBe("Tomorrow 1 ›");
    click($("[data-testid=home-more-today]"));
    click($("[data-testid=home-tomorrow]"));
    expect(rows()).toEqual(["fd_a", "fd_b", "fd_c", "fd_d", "fd_e", "fd_t"]);
  });

  it("filters both groups by a chip, from the chip row or ⌘K", () => {
    const filters = [{ publisher: { type: "thread" as const, id: "thr_sweep" }, spec: { id: "mail", name: "Email", match: { kind: "email" } }, scopePrefix: null }];
    state.overview = home([mail("fd_m1", "Ines Varga"), at("fd_a", 1)], { filters });
    render(<FeedPage />);
    expect($("[data-testid=home-chip-email]")?.textContent).toContain("Email");
    click($("[data-testid=home-chip-email]"));
    expect(rows()).toEqual(["fd_m1"]);
    const commands = homeCommands();
    expect(commands.map((command) => command.title)).toEqual(expect.arrayContaining(["Filter: All", "Filter: Email", "Home: Search", "Home: Keyboard shortcuts"]));
    act(() => commands.find((command) => command.title === "Filter: All")!.run());
    expect(rows()).toEqual(["fd_a", "fd_m1"]);
  });

  it("/ searches the list; N goes to Now & next; ? shows the keys and Esc closes them; no Needs you pill", () => {
    state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa"), at("fd_soon", 0.2)]);
    render(<FeedPage />);
    expect($("[data-testid=home-needs-you]")).toBeNull();
    expect(container.textContent).not.toMatch(/needs? you/i);
    key({ key: "j" });
    key({ key: "j" });
    key({ key: "n" });
    expect(focusedId()).toBe("fd_soon");
    key({ key: "?" });
    expect($("[data-testid=home-keys]")?.textContent).toContain("Now & next");
    expect($("[data-testid=home-keys]")?.textContent).not.toContain("needs you");
    key({ key: "Escape" });
    expect($("[data-testid=home-keys]")).toBeNull();
    key({ key: "/" });
    type($<HTMLInputElement>("[data-testid=home-search]")!, "rui");
    expect(rows()).toEqual(["fd_m2"]);
  });

  it("⌘↵ sends the primary action with the edits; E runs the finish; expanded detail buttons show their keys", () => {
    state.overview = home([withActions("email", {}, { id: "fd_email" }), feedItem("task")]);
    render(<FeedPage />);
    // Works directly on the inline triage card without opening detail.
    key({ key: "Enter", metaKey: true });
    expect(state.call).toHaveBeenCalledWith("feed.act", { id: "fd_email", actionId: "send", edits: {} });
    key({ key: "e" });
    expect(state.call).toHaveBeenLastCalledWith("feed.act", { id: "fd_email", actionId: "archive", edits: {} });
    // Expanded detail pane buttons show key hints.
    key({ key: "Enter" });
    expect($("[data-testid=home-pane] [data-testid=feed-primary]")?.textContent).toContain("⌘↵");
  });

  it("a close action leaves the list at once, with its outcome and an Undo", async () => {
    state.overview = home([feedItem("email"), feedItem("text")]);
    render(<FeedPage />);
    key({ key: "e" });
    expect(state.call).toHaveBeenCalledWith("feed.act", { id: "fd_email", actionId: "done", edits: {} });
    expect($("[data-testid=feed-toast]")?.textContent).toContain("Done");
    expect(focusedId()).toBe("fd_text");
    await act(async () => { [...container.querySelectorAll("[data-testid=feed-toast] button")].find((button) => button.textContent === "Undo")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(state.call).toHaveBeenCalledWith("feed.reopen", { id: "fd_email" });
  });

  it("W asks Won't do's optional reason; Enter sends it", () => {
    state.overview = home([feedItem("email"), feedItem("text")]);
    render(<FeedPage />);
    key({ key: "w" });
    const input = $<HTMLInputElement>("[data-testid=feed-wont-do-form] input")!;
    expect(document.activeElement).toBe(input);
    key({ key: "w" }, input);
    type(input, "  Not mine to answer ");
    click($("[data-testid=feed-reason-send]"));
    expect(state.call).toHaveBeenCalledWith("feed.act", { id: "fd_email", actionId: "wont_do", edits: {}, input: { reason: "Not mine to answer" } });
  });

  it("S opens Snooze, . opens More; single keys don't fire while typing", () => {
    state.overview = home([feedItem("email")]);
    render(<FeedPage />);
    key({ key: "s" });
    expect($("[data-open]")).not.toBeNull();
    key({ key: "ArrowDown" });
    expect(focusedId()).toBe("fd_email");
    click($("[data-row=fd_email]"));
    click($("[data-testid=feed-draft] button"));
    key({ key: "e" }, $<HTMLTextAreaElement>("[data-testid=feed-draft] textarea")!);
    expect(state.call).not.toHaveBeenCalledWith("feed.act", expect.anything());
  });

  it("an open ask keeps the item's keys from acting, while the list's own keys still work and its arrows close the ask", async () => {
    const { showHomeAsk, homeAskId } = await import("../../ask/ui/state");
    state.overview = home([feedItem("email"), feedItem("text")]);
    render(<FeedPage />);
    act(() => showHomeAsk("thr_ask"));
    expect($("[data-testid=ask-pane]")).not.toBeNull();
    key({ key: "e" });
    expect(state.call).not.toHaveBeenCalledWith("feed.act", expect.anything());
    key({ key: "?" });
    expect($("[data-testid=home-keys]")).not.toBeNull();
    click($("[data-testid=home-keys]"));
    key({ key: "ArrowDown" });
    expect(homeAskId()).toBeNull();
    expect(focusedId()).toBe("fd_email");
  });

  it("with focus inside the open ask, none of the list's keys act: the ask stays", async () => {
    const { showHomeAsk, homeAskId } = await import("../../ask/ui/state");
    state.overview = home([feedItem("email"), feedItem("text")]);
    render(<FeedPage />);
    act(() => showHomeAsk("thr_ask"));
    const inside = $<HTMLButtonElement>("[data-testid=ask-pane-inner]")!;
    for (const each of [{ key: "ArrowDown" }, { key: "j" }, { key: "k" }, { key: "/" }, { key: "?" }, { key: "n" }]) key(each, inside);
    expect(homeAskId()).toBe("thr_ask");
    expect($("[data-testid=home-keys]")).toBeNull();
  });

  it(". opens More", () => {
    state.overview = home([withActions("email", {}, { id: "fd_email" })]);
    render(<FeedPage />);
    expect($("[data-open]")).toBeNull();
    key({ key: "." });
    expect($("[data-open]")).not.toBeNull();
  });

  it("Handled for you is folded at the bottom; open, its rows undo, and ⇧E hides them only from the open list, with an Undo", async () => {
    const handled = [
      { id: "fh_1", text: "Archived 3 newsletters", who: "Inbox sweep", at: NOW - HOUR, undo: true, link: null, undone: false, publisher: { type: "thread", id: "thr_sweep", title: "Inbox sweep" } },
      { id: "fh_2", text: "Paid the water bill", who: "Bills", at: NOW - 2 * HOUR, undo: false, link: { label: "Open", href: "/pages/x" }, undone: false, publisher: { type: "thread", id: "thr_bills", title: "Bills" } },
    ];
    state.overview = home([feedItem("email")], { handled });
    state.answers["feed.handled.clear"] = { ids: ["fh_1", "fh_2"] };
    const titles = () => homeCommands().map((command) => command.title);
    render(<FeedPage />);
    // Folded: ⇧E does nothing, and ⌘K offers no Clear.
    key({ key: "E", shiftKey: true });
    expect(titles()).not.toContain("Home: Clear Handled for you");
    expect($("[data-testid=home-handled]")?.textContent).toContain("Handled for you today · 2");
    expect($("[data-testid=home-handled-rows]")).toBeNull();
    click($("[data-testid=home-handled]"));
    click([...container.querySelectorAll("[data-testid=home-handled-rows] button")].find((button) => button.textContent === "Undo")!);
    expect(state.call).toHaveBeenCalledWith("feed.handled.undo", { id: "fh_1" });
    click([...container.querySelectorAll("[data-testid=home-handled-rows] button")].find((button) => button.textContent === "Open")!);
    expect(state.open).toHaveBeenCalledWith("/pages/x", { source: "botPage", title: "Open" });
    // Open, but the focus on an item: still nothing.
    click($("[data-row=fd_email]"));
    key({ key: "E", shiftKey: true });
    expect(titles()).not.toContain("Home: Clear Handled for you");
    expect(state.call).not.toHaveBeenCalledWith("feed.handled.clear", expect.anything());
    // On a Handled row: ⇧E hides the rows, and the toast's Undo brings the same ones back.
    key({ key: "j" });
    expect($("[data-testid=home-handled-pane]")).not.toBeNull();
    expect(titles()).toContain("Home: Clear Handled for you");
    key({ key: "E", shiftKey: true });
    await flush();
    expect(state.call).toHaveBeenCalledWith("feed.handled.clear", { botId: "bot_main", timeZone: zone });
    expect($("[data-testid=feed-toast]")?.textContent).toContain("Cleared 2 handled");
    click([...container.querySelectorAll("[data-testid=feed-toast] button")].find((button) => button.textContent === "Undo")!);
    await flush();
    expect(state.call).toHaveBeenCalledWith("feed.handled.restore", { botId: "bot_main", ids: ["fh_1", "fh_2"] });
  });

  it("Ask: T expands and focuses the field, ↵ asks the owner with the item, the answer streams in, and an agent's draft edit can be undone", async () => {
    const item = feedItem("email");
    state.overview = home([item]);
    state.answers["feed.ask.threads"] = { target: { threadId: "thr_sweep", title: "Inbox sweep", via: "owner" }, threads: [{ threadId: "thr_sweep", title: "Inbox sweep", role: "owner" }, { threadId: "thr_main", title: "Main", role: "main" }] };
    state.answers["feed.ask"] = { threadId: "thr_sweep", title: "Inbox sweep", askId: "ask_1" };
    state.answers["feed.ask.reply"] = { text: "Adding a line", done: false };
    render(<FeedPage />);
    key({ key: "t" });
    await flush();
    expect($("[data-testid=home-ask-picker]")?.textContent).toContain("Inbox sweep");
    const input = $<HTMLInputElement>("[data-testid=home-ask-input]")!;
    expect(document.activeElement).toBe(input);
    type(input, "Offer a discount?");
    await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(state.call).toHaveBeenCalledWith("feed.ask", { id: "fd_email", question: "Offer a discount?" });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    expect(state.call).toHaveBeenCalledWith("feed.ask.reply", { threadId: "thr_sweep", askId: "ask_1" });
    expect($("[data-testid=home-ask-answer]")?.textContent).toContain("Adding a line");
    // The owner's turn changed the draft: once the answer is done, the pane marks the new words, and Undo puts the old text back.
    const edited = { ...item, payload: { ...item.payload, draft: { body: "Hi Ines, yes to all three. 15% off year two." } } };
    state.overview = home([edited]);
    render(<FeedPage />);
    await flush();
    expect($("[data-testid=home-ask-edit]")).toBeNull();
    state.answers["feed.ask.reply"] = { text: "Added a line", done: true };
    await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    expect($("[data-testid=feed-draft-edit]")?.textContent).toBe(" 15% off year two.");
    click($("[data-testid=home-ask-undo-edit]"));
    expect(state.call).toHaveBeenCalledWith("feed.edit", { id: "fd_email", edits: { "draft.body": "Hi Ines, yes to all three." } });
    expect($("[data-testid=feed-draft-edit]")).toBeNull();
    click($("[data-testid=home-ask-open]"));
    expect(state.open).toHaveBeenCalledWith("/threads/thr_sweep", { source: "botPage", title: "Inbox sweep" });
  });

  it("Ask: hides New conversation for a single-thread Bot while keeping Main", async () => {
    const item = feedItem("email");
    state.overview = home([item]);
    state.answers["feed.ask.threads"] = {
      target: { threadId: "thr_main", title: "Main", via: "main" },
      threads: [{ threadId: "thr_main", title: "Main", role: "main" }],
      singleThread: true,
    };
    render(<FeedPage />);
    key({ key: "t" });
    await flush();
    expect($("[data-testid=home-ask-picker]")?.textContent).toContain("Main");
    expect($("[data-testid=home-ask-new]")).toBeNull();
    expect($("[data-testid=home-ask-quick]")).not.toBeNull();
  });

  it("draws a meeting with its afternoon strip and the clash", () => {
    const start = NOW + 2 * HOUR;
    const meeting = feedItem("event", { id: "fd_sync", title: "Design sync", anchor: { type: "start", at: start, end: start + HOUR }, payload: { title: "Design sync", start, end: start + HOUR, location: "Zoom", attendees: [{ name: "Mara Ito" }], conflict: { title: "Dentist", start: start + 30 * MIN, end: start + 90 * MIN }, notes: "Bring the Q1 plan" } });
    state.overview = home([meeting]);
    render(<FeedPage />);
    click($("[data-row=fd_sync]"));
    expect($("[data-testid=home-meeting]")?.textContent).toContain("With Mara Ito");
    expect($("[data-testid=home-strip-clash]")?.textContent).toBe("Dentist");
    expect($("[data-testid=home-meeting-notes]")?.textContent).toContain("Bring the Q1 plan");
  });

  it("opens deep views as Workbench tabs, and won't open a link that isn't http(s) or an app path", () => {
    state.overview = home([feedItem("email"), feedItem("text", { id: "fd_bad", link: { label: "Open thread", href: "javascript:alert(1)" } })]);
    render(<FeedPage />);
    click($("[data-row=fd_email]"));
    click($("[data-testid=feed-link]"));
    expect(state.open).toHaveBeenCalledWith("https://mail.example.com/t/1", { source: "botPage", title: "Open thread" });
    key({ key: "j" });
    click($("[data-testid=feed-link]"));
    expect(state.open).toHaveBeenCalledTimes(1);
    expect($("[role=alert]")?.textContent).toContain("isn't an http(s) link or an app path");
  });

  it("holds a publisher on probation at the bottom, folded under its name", () => {
    state.overview = home([feedItem("text")], { held: [{ publisher: { type: "thread", id: "thr_x", title: "Inbox sweep" }, items: [feedItem("email")] }] });
    render(<FeedPage />);
    expect($("[data-testid=feed-held]")?.textContent).toContain("Inbox sweep · 1 held");
  });

  it("says the Inbox is clear when the list is empty", () => {
    state.overview = home([]);
    render(<FeedPage />);
    expect($("[data-testid=feed-empty]")?.textContent).toContain("Inbox clear.");
  });

  describe("review fixes", () => {
    const ask = async (question: string) => {
      const input = $<HTMLInputElement>("[data-testid=home-ask-input]")!;
      act(() => input.focus());
      type(input, question);
      await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    };
    const finish = async () => {
      state.answers["feed.ask.reply"] = { text: "Done", done: true };
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    };

    it("Ask offers no Keep/Undo for the user's own draft edits, during the answer or after it", async () => {
      const item = feedItem("email");
      state.overview = home([item]);
      state.answers["feed.ask"] = { threadId: "thr_main", title: "Main", askId: "ask_1" };
      state.answers["feed.ask.reply"] = { text: "Looking", done: false };
      render(<FeedPage />);
      click($("[data-row=fd_email]"));
      await flush();
      await ask("Shorter?");
      // The user edits the draft while the answer comes in; the answer changes nothing.
      state.overview = home([{ ...item, edits: { "draft.body": "My own words." } }]);
      render(<FeedPage />);
      await finish();
      expect($("[data-testid=home-ask-edit]")).toBeNull();
      expect($("[data-testid=feed-draft-edit]")).toBeNull();
      // A later edit by the user isn't the agent's either.
      state.overview = home([{ ...item, edits: { "draft.body": "Later words." } }]);
      render(<FeedPage />);
      await flush();
      expect($("[data-testid=home-ask-edit]")).toBeNull();
    });

    it("Keep/Undo goes away once the user edits the agent's draft, so Undo can't write over it", async () => {
      const item = feedItem("email");
      state.overview = home([item]);
      state.answers["feed.ask"] = { threadId: "thr_main", title: "Main", askId: "ask_1" };
      state.answers["feed.ask.reply"] = { text: "Looking", done: false };
      render(<FeedPage />);
      click($("[data-row=fd_email]"));
      await flush();
      await ask("Shorter?");
      const edited = { ...item, payload: { ...item.payload, draft: { body: "Short." } } };
      state.overview = home([edited]);
      render(<FeedPage />);
      await finish();
      expect($("[data-testid=home-ask-edit]")).not.toBeNull();
      state.overview = home([{ ...edited, edits: { "draft.body": "Short, and mine." } }]);
      render(<FeedPage />);
      await flush();
      expect($("[data-testid=home-ask-edit]")).toBeNull();
    });

    it("↵ opens only the focused row; on a button it does what the button does", () => {
      state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
      render(<FeedPage />);
      const primary = $("[data-row=fd_m1] [data-testid=feed-primary]")!;
      act(() => primary.focus());
      const onButton = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      act(() => { primary.dispatchEvent(onButton); });
      expect(onButton.defaultPrevented).toBe(false);
      expect(state.call).not.toHaveBeenCalledWith("feed.read", expect.anything());
      act(() => $<HTMLElement>("[data-row=fd_m1]")!.focus());
      key({ key: "Enter" });
      expect(open()).toBe("fd_m1");
      expect(state.call).toHaveBeenCalledWith("feed.read", { id: "fd_m1" });
    });

    it("keys pressed outside Home do nothing in it", () => {
      state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
      render(<FeedPage />);
      const outside = document.createElement("button");
      document.body.append(outside);
      try {
        act(() => outside.focus());
        for (const init of [{ key: "j" }, { key: "/" }, { key: "?" }, { key: "Enter" }, { key: "E", shiftKey: true }, { key: "Enter", metaKey: true }]) key(init, outside);
        expect(focusedId()).toBe("fd_m1");
        expect($("[data-testid=home-pane]")).toBeNull();
        expect($("[data-testid=home-search]")).toBeNull();
        expect($("[data-testid=home-keys]")).toBeNull();
        expect(state.call.mock.calls.map(([method]) => method)).not.toContain("feed.act");
        expect(state.call).not.toHaveBeenCalledWith("feed.read", expect.anything());
      } finally {
        outside.remove();
      }
    });

    it("⌘↵ in Ask sends the question and in search opens the first match; neither runs the item's action", async () => {
      state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
      state.answers["feed.ask"] = { threadId: "thr_main", title: "Main", askId: "ask_1" };
      state.answers["feed.ask.reply"] = { text: "", done: false };
      render(<FeedPage />);
      click($("[data-row=fd_m1]"));
      await flush();
      const input = $<HTMLInputElement>("[data-testid=home-ask-input]")!;
      act(() => input.focus());
      type(input, "Why?");
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })); });
      expect(state.call).toHaveBeenCalledWith("feed.ask", { id: "fd_m1", question: "Why?" });
      act(() => $<HTMLElement>("[data-row=fd_m1]")!.focus());
      key({ key: "/" });
      const search = $<HTMLInputElement>("[data-testid=home-search]")!;
      act(() => search.focus());
      type(search, "Rui");
      key({ key: "Enter", metaKey: true }, search);
      expect(open()).toBe("fd_m2");
      expect(state.call.mock.calls.map(([method]) => method)).not.toContain("feed.act");
    });

    it("draws a meeting on another day on that day's strip", () => {
      const start = homeDay(NOW, zone).tomorrowEnd - 9 * HOUR;
      const meeting = feedItem("event", { id: "fd_tmr", title: "Design sync", anchor: { type: "start", at: start, end: start + HOUR }, payload: { title: "Design sync", start, end: start + HOUR } });
      state.overview = home([meeting]);
      render(<FeedPage />);
      click($("[data-testid=home-tomorrow]"));
      click($("[data-row=fd_tmr]"));
      const block = [...container.querySelectorAll<HTMLElement>("[data-testid=home-strip] span[title]")].find((span) => span.title === "Design sync")!;
      expect(parseFloat(block.style.left)).toBeLessThan(100);
      expect(parseFloat(block.style.width)).toBeGreaterThan(5);
    });

    it("when the open row leaves, by a refresh or a close elsewhere, its neighbour opens, not the top", () => {
      const list = [mail("fd_a", "Ines Varga"), mail("fd_b", "Rui Costa"), mail("fd_c", "Mara Ito")];
      state.overview = home(list);
      render(<FeedPage />);
      key({ key: "j" });
      key({ key: "Enter" });
      expect(open()).toBe("fd_b");
      state.overview = home([list[0]!, list[2]!]);
      render(<FeedPage />);
      expect(open()).toBe("fd_c");
      // The last one leaving: the one before it.
      state.overview = home([list[0]!]);
      render(<FeedPage />);
      expect(open()).toBe("fd_a");
    });
  });

  describe("second review fixes", () => {
    const undo = () => act(async () => { [...container.querySelectorAll("[data-testid=feed-toast] button")].find((button) => button.textContent === "Undo")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

    it("Undo after E opens the item again once the list has it; meanwhile the open row stays", async () => {
      const list = [mail("fd_a", "Ines Varga"), feedItem("email"), mail("fd_c", "Mara Ito")];
      state.overview = home(list);
      render(<FeedPage />);
      key({ key: "j" });
      key({ key: "Enter" });
      expect(open()).toBe("fd_email");
      key({ key: "e" });
      expect(open()).toBe("fd_c");
      state.overview = home([list[0]!, list[2]!]);
      render(<FeedPage />);
      await undo();
      expect(state.call).toHaveBeenCalledWith("feed.reopen", { id: "fd_email" });
      expect(open()).toBe("fd_c");
      state.overview = home(list);
      render(<FeedPage />);
      expect(open()).toBe("fd_email");
    });

    it("a row asked for that never comes: after a moment, the row that was open stays", async () => {
      const list = [mail("fd_a", "Ines Varga"), mail("fd_b", "Rui Costa")];
      state.overview = home(list);
      render(<FeedPage />);
      key({ key: "j" });
      act(() => requestHomeFocus("fd_ghost", false));
      expect(open()).toBe("fd_b");
      await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
      state.overview = home([mail("fd_new", "Mara Ito"), ...list]);
      render(<FeedPage />);
      expect(open()).toBe("fd_b");
    });

    it("G then N opens the line's popover when the key is outside an open Home", () => {
      state.overview = home([at("fd_soon", 0.2), mail("fd_m1", "Ines Varga")]);
      render(<><FeedPage /><HeadsUp /></>);
      const line = $<HTMLElement>("[data-testid=heads-up]")!;
      act(() => line.focus());
      key({ key: "g" });
      key({ key: "n" });
      expect(line.closest("[data-open]")).not.toBeNull();
    });

    it("Keep/Undo still shows when the agent's change lands after the answer, but not once the moment has passed", async () => {
      const item = feedItem("email");
      const edited = { ...item, payload: { ...item.payload, draft: { body: "Short." } } };
      state.overview = home([item]);
      state.answers["feed.ask"] = { threadId: "thr_main", title: "Main", askId: "ask_1" };
      state.answers["feed.ask.reply"] = { text: "Done", done: true };
      render(<FeedPage />);
      click($("[data-row=fd_email]"));
      await flush();
      const ask = async () => {
        const input = $<HTMLInputElement>("[data-testid=home-ask-input]")!;
        act(() => input.focus());
        type(input, "Shorter?");
        await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      };
      await ask();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      state.overview = home([edited]);
      render(<FeedPage />);
      await flush();
      expect($("[data-testid=home-ask-edit]")).not.toBeNull();
      click([...container.querySelectorAll("[data-testid=home-ask-edit] button")].find((button) => button.textContent?.includes("Keep"))!);
      // Asked again: a change that lands after the moment isn't the answer's.
      await ask();
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      state.overview = home([{ ...edited, payload: { ...edited.payload, draft: { body: "Shorter." } } }]);
      render(<FeedPage />);
      await flush();
      expect($("[data-testid=home-ask-edit]")).toBeNull();
    });
  });

  describe("the title-bar line outside Home", () => {
    const popoverRows = () => [...container.querySelectorAll("[data-testid=heads-up-row]")].map((row) => row.getAttribute("data-row"));
    const popoverOpen = () => $("[data-testid=heads-up]")!.closest("[data-open]") !== null;

    it("says what's next within the hour, and nothing when nothing is", () => {
      state.overview = home([at("fd_soon", 0.2), at("fd_later", 3), mail("fd_m1", "Ines Varga")]);
      render(<HeadsUp />);
      expect($("[data-testid=heads-up]")?.textContent).toBe("Next: fd_soon in 12m");
      expect(popoverRows()).toEqual(["fd_soon", "fd_later"]);
      expect($("[data-testid=heads-up-popover]")?.textContent ?? "").not.toMatch(/needs? you/i);
      state.overview = home([at("fd_later", 3), mail("fd_m1", "Ines Varga")]);
      render(<><HeadsUp /></>);
      expect(container.innerHTML).toBe("");
      const row = (hours: number, overrides = {}) => ({ item: at("fd_x", hours), at: NOW + hours * HOUR, end: null, overdue: false, snoozed: false, toAnswer: false, filters: [], ...overrides });
      expect(headsUpText(row(0.75), NOW, "UTC")).toBe("Next: fd_x at 2:33");
      expect(headsUpText(row(-1, { overdue: true }), NOW, "UTC")).toBe("Next: fd_x overdue");
    });

    it("opens with G then N; ↵ on a row opens it in Home, T opens it with the cursor in Ask", async () => {
      state.overview = home([at("fd_soon", 0.2), at("fd_later", 3)]);
      render(<HeadsUp />);
      expect(popoverOpen()).toBe(false);
      key({ key: "g" });
      key({ key: "n" });
      expect(popoverOpen()).toBe(true);
      click($("[data-row=fd_later]"));
      expect(state.navigate).toHaveBeenCalledWith("/studio/home");
      render(<FeedPage />);
      expect(open()).toBe("fd_later");
      render(<HeadsUp />);
      key({ key: "t" }, $("[data-row=fd_soon]")!);
      render(<FeedPage />);
      await flush();
      expect(open()).toBe("fd_soon");
      expect(document.activeElement).toBe($("[data-testid=home-ask-input]"));
    });

    it("an open Home shows the row at once, clearing its search, and keeps G then N for its own list", () => {
      state.overview = home([at("fd_soon", 0.2), mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
      render(<><FeedPage /><HeadsUp /></>);
      key({ key: "/" });
      type($<HTMLInputElement>("[data-testid=home-search]")!, "Ines");
      expect(rows()).toEqual(["fd_m1"]);
      act(() => $<HTMLInputElement>("[data-testid=home-search]")!.blur());
      act(() => requestHomeFocus("fd_m2", false));
      expect(rows()).toEqual(["fd_soon", "fd_m1", "fd_m2"]);
      expect(open()).toBe("fd_m2");
      key({ key: "g" });
      key({ key: "n" });
      expect(popoverOpen()).toBe(false);
      expect(open()).toBe("fd_soon");
    });
  });

  describe("triage card review fixes", () => {
    it("cold deep-link keeps detailOpen while loading and opens the item once data arrives", () => {
      state.overview = null;
      act(() => requestHomeFocus("fd_m2", false));
      render(<FeedPage />);
      // Still loading: detail pane stays open waiting for the target item.
      expect($("[data-testid=home-pane]")).not.toBeNull();
      state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
      render(<FeedPage />);
      expect(open()).toBe("fd_m2");
    });

    it("Snooze -> Pick a time on a non-focused card while detail or Ask is open shows the modal picker and keeps shortcuts alive", async () => {
      const { showHomeAsk, closeHomeAsk } = await import("../../ask/ui/state");
      state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
      render(<FeedPage />);
      // Expand first card, then click Pick a time on the second (non-focused) card.
      click($("[data-row=fd_m1]"));
      expect(open()).toBe("fd_m1");
      click($("[data-row=fd_m2] [data-testid=feed-snooze-pick]"));
      expect($("[data-testid=feed-pick-time]")).not.toBeNull();
      key({ key: "Escape" });
      expect($("[data-testid=feed-pick-time]")).toBeNull();
      // Shortcuts still work after closing the modal picker.
      key({ key: "j" });
      expect(open()).toBe("fd_m2");

      // Also works while Home Ask is open.
      act(() => showHomeAsk("thr_ask"));
      click($("[data-row=fd_m1] [data-testid=feed-snooze-pick]"));
      expect($("[data-testid=feed-pick-time]")).not.toBeNull();
      act(() => closeHomeAsk());
    });

    it("pressing . or s on a card without that menu does not lock out shortcuts, and Esc clears open menus", () => {
      const bare = feedItem("text", {
        id: "fd_bare",
        surfacedAt: NOW,
        actions: [{ id: "complete", label: "Complete", type: "close", outcome: "done" }],
      });
      state.overview = home([bare, mail("fd_m2", "Rui Costa", { surfacedAt: NOW - MIN })]);
      render(<FeedPage />);
      expect(focusedId()).toBe("fd_bare");
      // Neither More nor Snooze exists on fd_bare: pressing . and s must not freeze navigation.
      key({ key: "." });
      key({ key: "s" });
      key({ key: "j" });
      expect(focusedId()).toBe("fd_m2");
      // On fd_m2 (which has Snooze), s opens it and Esc clears it so navigation resumes.
      key({ key: "s" });
      expect($("[data-open]")).not.toBeNull();
      key({ key: "Escape" });
      key({ key: "k" });
      expect(focusedId()).toBe("fd_bare");
    });

    it("closing detail re-focuses the current card so pressing ↵ immediately re-expands it", () => {
      state.overview = home([mail("fd_m1", "Ines Varga"), mail("fd_m2", "Rui Costa")]);
      render(<FeedPage />);
      click($("[data-row=fd_m1]"));
      expect(open()).toBe("fd_m1");
      // Move focus inside the detail pane, then close detail with the close button.
      const closeBtn = $<HTMLButtonElement>("[data-testid=home-pane-close]")!;
      act(() => closeBtn.focus());
      click(closeBtn);
      expect($("[data-testid=home-pane]")).toBeNull();
      expect(document.activeElement).toBe($("[data-row=fd_m1]"));
      key({ key: "Enter" });
      expect(open()).toBe("fd_m1");
    });

    it("renders each card title as an accessible button that expands the card", () => {
      state.overview = home([mail("fd_m1", "Ines Varga")]);
      render(<FeedPage />);
      const titleBtn = $("[data-row=fd_m1] [data-testid=triage-title]")!;
      expect(titleBtn.tagName).toBe("BUTTON");
      expect(titleBtn.getAttribute("type")).toBe("button");
      click(titleBtn);
      expect(open()).toBe("fd_m1");
    });

    it("closes the detail pane when switching BotScopePills scope", () => {
      state.spaces = {
        bots: [
          { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, needsYou: false },
          { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null, needsYou: false },
        ],
        currentBotId: "bot_a",
      };
      state.overview = home([mail("fd_m1", "Ines Varga", { botId: "bot_a" })]);
      render(<FeedPage />);
      click($("[data-row=fd_m1]"));
      expect(open()).toBe("fd_m1");
      const betaPill = [...container.querySelectorAll<HTMLButtonElement>("[data-testid=bot-scope-pill]")][2]!;
      click(betaPill);
      expect($("[data-testid=home-pane]")).toBeNull();
    });
  });
});

describe("brief card", () => {
  const long = () => feedItem("brief", { id: "fd_brief" }, { ...LONG_BRIEF, primary: undefined });

  it("draws the lead as a headline, each section under its accented label, and each item as a card", () => {
    card(long());
    expect($("[data-testid=feed-brief-lead]")?.textContent).toBe("An open 70B model tops the coding leaderboard, and the new export rules land next week.");
    const sections = [...container.querySelectorAll("[data-testid=feed-brief-section]")];
    expect(sections.map((section) => [section.getAttribute("aria-label"), section.getAttribute("data-accent")])).toEqual([
      ["AI labs", "violet"], ["Abroad", "blue"], ["Policy", "amber"], ["Security", "red"], ["Markets", "green"], ["Outside my lane", "gray"],
    ]);
    expect(container.querySelectorAll("[data-testid=feed-brief-item]")).toHaveLength(14);
    const first = $("[data-testid=feed-brief-item]")!;
    expect(first.querySelector("div")?.textContent).toBe("Northwind releases an open 70B coding model");
    expect(first.querySelector("[data-testid=feed-brief-source]")?.textContent).toBe("Northwind blog");
    // Inline Markdown only: bold, and the summary's link, drawn; no Markdown block renderer.
    expect(first.querySelector("p strong")?.textContent).toBe("three of four");
    expect(first.querySelector("p a")?.getAttribute("href")).toBe("https://example.com/northwind/report");
    expect($("[data-markdown]")).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("long-horizon-bench");
  });

  it("opens link buttons and summary links through the card's open, and keeps the kind's actions", () => {
    const { onOpen } = card(long());
    click([...container.querySelectorAll("[data-testid=feed-brief-link]")].find((button) => button.textContent?.startsWith("Weights"))!);
    expect(onOpen).toHaveBeenLastCalledWith("https://example.com/northwind/weights", "Weights");
    click($("[data-testid=feed-brief-item] p a"));
    expect(onOpen).toHaveBeenLastCalledWith("https://example.com/northwind/report", "https://example.com/northwind/report");
    expect($("[data-testid=feed-primary]")?.textContent).toBe("OK");
  });

  it("shows the title and N items across M sections on Home's row, never the Markdown", () => {
    expect(itemLine(long())).toBe("14 items across 6 sections");
    expect(itemLine(feedItem("text"))).toBe(EXAMPLES.text.summary);
    expect(detail({ item: long(), at: 1, end: null, overdue: false, snoozed: false, toAnswer: false, filters: [] }, { start: 0, timeZone: "UTC" })).toBe("14 items across 6 sections");
  });
});

describe("a text card's HTML body", () => {
  const update = (payload: Record<string, unknown> = STATUS_UPDATE.payload) => feedItem("text", { id: "fd_update" }, { ...STATUS_UPDATE, payload });

  it("draws the HTML in the feed's style: headings, badges, stats, a callout, a table and links; not the Markdown", () => {
    card(update());
    const body = $("[data-testid=feed-html]")!;
    expect(body.classList.contains("feed-html")).toBe(true);
    expect(body.querySelector("h2")?.textContent).toBe("Where it stands");
    expect([...body.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["What changed", "Checks"]);
    expect([...body.querySelectorAll(".badge")].map((badge) => [badge.textContent, badge.className])).toEqual([
      ["On track", "badge green"], ["1 risk", "badge amber"], ["UI", "badge blue"], ["Passed", "badge green"], ["2 failed", "badge red"], ["Queued", "badge gray"],
    ]);
    expect([...body.querySelectorAll(".stat .value")].map((value) => value.textContent)).toEqual(["1,284", "2", "7", "212 ms"]);
    expect(body.querySelector(".callout.warn strong")?.textContent).toBe("Risk:");
    expect([...body.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent))).toEqual([
      ["Unit", "Passed", "4m 12s"], ["Integration", "2 failed", "11m 40s"], ["End to end", "Queued", "—"],
    ]);
    expect(body.querySelector(".cols .kv")?.children).toHaveLength(4);
    expect($("[data-markdown]")).toBeNull();
    // The one stylesheet, put in the page once however many cards draw.
    card(update());
    expect(document.querySelectorAll("style#studio-feed-html")).toHaveLength(1);
    expect(document.getElementById("studio-feed-html")?.textContent).toBe(FEED_HTML_CSS);
  });

  it("opens links in the browser through the card's open, never in place", () => {
    const { onOpen } = card(update());
    const link = [...container.querySelectorAll<HTMLAnchorElement>("[data-testid=feed-html] a")].find((a) => a.textContent === "CI run 1842")!;
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => { link.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenLastCalledWith("https://example.com/atlas/ci/1842", "https://example.com/atlas/ci/1842");
  });

  it("cleans the HTML again before drawing it: no script, handler, style or other class reaches the page", () => {
    card(update({ markdown: "m", html: "<p onclick=\"alert(1)\" style=\"color:red\">Hi <a href=\"javascript:alert(1)\">x</a></p><img src=\"https://example.com/a.png\" onerror=\"alert(1)\"><script>window.bad = 1</script><div class=\"callout evil\">c</div><svg><a href=\"https://x\">s</a></svg>" }));
    const body = $("[data-testid=feed-html]")!;
    const shape = () => [...body.querySelectorAll("*")].map((element) => [element.tagName.toLowerCase(), element.getAttributeNames().sort().join(" ")]);
    // The image is off: its placeholder, and no <img> to load.
    expect(shape()).toEqual([["p", ""], ["span", "class data-testid"], ["div", "class"]]);
    expect(body.textContent).toBe("Hi xImage from example.comc");
    act(() => { $("[data-testid=feed-html-load-images]")!.click(); });
    expect(shape()).toEqual([["p", ""], ["img", "alt decoding loading referrerpolicy src"], ["div", "class"]]);
    expect(body.textContent).toBe("Hi xc");
    expect(body.querySelector("img")?.getAttribute("src")).toBe("https://example.com/a.png");
    expect(body.querySelector("div")?.className).toBe("callout");
    expect((window as unknown as { bad?: number }).bad).toBeUndefined();
  });

  it("keeps images off until Load images, for this card only, and never remembers it", () => {
    card(update());
    const body = () => $("[data-testid=feed-html]")!;
    // No <img> in the page, so nothing loads: each image says where it would come from.
    expect(body().querySelector("img")).toBeNull();
    expect([...body().querySelectorAll("[data-testid=feed-html-image-off]")].map((off) => [off.textContent, off.getAttribute("title"), off.className])).toEqual([
      ["Image from example.com", "p95 latency over the week", "img-off"],
    ]);
    expect($("[data-testid=feed-html-images]")?.textContent).toBe("Images are off.Load images");
    // One click loads this card's images, and the bar goes.
    act(() => { $("[data-testid=feed-html-load-images]")!.click(); });
    expect([...body().querySelectorAll("img")].map((img) => [img.getAttribute("src"), img.getAttribute("referrerpolicy"), img.getAttribute("loading")])).toEqual([
      ["https://example.com/atlas/latency.png", "no-referrer", "lazy"],
    ]);
    expect(body().querySelector(".img-off")).toBeNull();
    expect($("[data-testid=feed-html-images]")).toBeNull();
    // New HTML in the same card starts with its images off again.
    card(update({ markdown: "m", html: '<p>Next</p><img src="https://cdn.example.org/b.png">' }));
    expect(body().querySelector("img")).toBeNull();
    expect(body().querySelector(".img-off")?.textContent).toBe("Image from cdn.example.org");
    // And the first HTML again: off, as on any new visit.
    card(update());
    expect(body().querySelector("img")).toBeNull();
    act(() => { $("[data-testid=feed-html-load-images]")!.click(); });
    render(null);
    card(update());
    expect(body().querySelector("img")).toBeNull();
    // HTML without images has no bar.
    card(update({ markdown: "m", html: "<p>Only text</p>" }));
    expect($("[data-testid=feed-html-images]")).toBeNull();
  });

  it("shows the Markdown without HTML, and the summary on Home's row", () => {
    card(update({ markdown: "Just **Markdown**" }));
    expect($("[data-testid=feed-html]")).toBeNull();
    expect($("[data-markdown]")?.textContent).toBe("Just **Markdown**");
    expect(itemLine(update())).toBe(STATUS_UPDATE.summary);
  });

  it("has OK, with Save as page in More", () => {
    card(update());
    expect($("[data-testid=feed-primary]")?.textContent).toBe("OK");
    expect(update().actions.map((action) => action.id)).toEqual(["read", "save_page", "snooze", "wont_do"]);
  });
});

describe("Home bot-scope pill bar", () => {
  it("hides the pill bar with one bot, defaults to All with multiple bots, and filters by bot on click", () => {
    const now = Date.UTC(2026, 11, 1, 15);
    const day = homeDay(now, "UTC");
    state.overview = { botId: "*", now, day, held: [], ...homeView({ items: [], snoozed: [], handled: [], filters: [], now, day }) };
    state.spaces = { bots: [{ id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, needsYou: false }], currentBotId: "bot_a" };
    render(<FeedPage />);
    expect($("[data-testid=bot-scope-pills]")).toBeNull();

    state.liveCalls = [];
    state.spaces = {
      bots: [
        { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, needsYou: false },
        { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null, needsYou: true },
      ],
      currentBotId: "bot_a",
    };
    render(<FeedPage key="multi" />);
    const pills = [...container.querySelectorAll<HTMLButtonElement>("[data-testid=bot-scope-pill]")];
    expect(pills.map((p) => p.dataset.botScope)).toEqual(["all", "bot_a", "bot_b"]);
    expect(pills.map((p) => p.textContent?.trim())).toEqual(["All", "⚡Alpha", "★Beta"]);
    expect(pills[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(state.liveCalls.some(([method, input]) => method === "feed.home" && (input as { botId?: string })?.botId === "*")).toBe(true);

    state.liveCalls = [];
    click(pills[2]!);
    expect(pills[2]!.getAttribute("aria-pressed")).toBe("true");
    expect(state.liveCalls.some(([method, input]) => method === "feed.home" && (input as { botId?: string })?.botId === "bot_b")).toBe(true);
  });

  it("clears a stale publisher filter when switching to a bot scope that lacks it, and renders distinct held publisher groups with bot badges in All scope", () => {
    const now = Date.UTC(2026, 11, 1, 15);
    const day = homeDay(now, "UTC");
    const pub = { type: "plugin" as const, id: "signals", title: "Signals" };
    const heldA = feedItem("email", { id: "held_a", botId: "bot_a", publisher: pub, title: "Held A" });
    const heldB = feedItem("email", { id: "held_b", botId: "bot_b", publisher: pub, title: "Held B" });
    const mailItem = feedItem("email", { id: "m1", botId: "bot_a", publisher: pub, title: "Mail 1", filters: ["mail"] });
    const allView = {
      botId: "*", now, day,
      held: [{ publisher: pub, items: [heldA] }, { publisher: pub, items: [heldB] }],
      ...homeView({ items: [mailItem], snoozed: [], handled: [], filters: [{ publisher: pub, scopePrefix: null, spec: { id: "mail", name: "Mail", match: { kind: "email" } } }], now, day }),
    };
    state.overview = allView;
    state.spaces = {
      bots: [
        { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, needsYou: false },
        { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null, needsYou: false },
      ],
      currentBotId: "bot_a",
    };
    render(<FeedPage />);
    // Both bots' held groups for the same publisher render distinctly with their bot badges.
    const heldGroups = [...container.querySelectorAll("[data-testid=feed-held]")];
    expect(heldGroups).toHaveLength(2);
    expect([...container.querySelectorAll("[data-testid=feed-held-bot]")].map((b) => b.textContent)).toEqual(["Alpha", "Beta"]);

    // Activate the "Mail" filter chip, then switch to Beta where no "Mail" filter exists.
    const mailChip = $<HTMLButtonElement>("[data-testid=home-chip-mail]")!;
    click(mailChip);
    expect(mailChip.getAttribute("aria-pressed")).toBe("true");
    state.overview = { botId: "bot_b", now, day, held: [], ...homeView({ items: [], snoozed: [], handled: [], filters: [], now, day }) };
    const betaPill = [...container.querySelectorAll<HTMLButtonElement>("[data-testid=bot-scope-pill]")][2]!;
    click(betaPill);
    // Stale filter was cleared, so empty state says "Inbox clear." instead of "Nothing matches."
    expect($("[data-testid=feed-empty]")?.textContent).toBe("Inbox clear.");
  });
});
