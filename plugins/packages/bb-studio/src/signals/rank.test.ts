import { afterEach, describe, expect, it, vi } from "vitest";
import { askSystemOne } from "../decisions/server/system-one";
import { resolveActions } from "../feed/actions";
import { FeedStore } from "../feed/store";
import { validatePublish } from "../feed/validate";
import { migratedSqlDb } from "../test/migrated-db";
import { sourceConfigSchema } from "./config";
import { COUNTED_OUTCOMES, historyWinner, RANK_DEFAULT, RANKABLE, rankCard, senderKeys } from "./rank";
import { ASK_CONCURRENCY, rule, type RulesDeps } from "./rules";

const T0 = Date.UTC(2026, 11, 1, 15, 0);
const config = sourceConfigSchema.parse({ mode: "push", command: ["x"], owner: "run_comms" });
const event = (id: string, address = "ines@northwind.example") => ({
  source: "mail", kind: "mail.new", id, at: T0, from: { name: "Ines", address }, summary: `Ines: Renewal ${id} — Could you confirm`, link: null,
  data: { text: "the whole body, secret" },
});
const script = (id: string) => ({ id, type: "script", script: "mail" });
/** The Fastmail template's email card, Archive first. */
const card = (address = "ines@northwind.example", payload: Record<string, unknown> = {}) => ({
  kind: "email", title: "Ines: Renewal", summary: "Renewal",
  payload: { from: { name: "Ines", address }, subject: "Renewal", received: T0, body: "the whole body, secret", ...payload },
  actions: [script("archive"), script("send"), script("forward"), "snooze", script("read"), "wont_do"], finish: "archive",
});
const ids = (actions: unknown[] | undefined) => (actions ?? []).map((entry) => (typeof entry === "string" ? entry : (entry as { id: string }).id));
type Asked = Parameters<NonNullable<RulesDeps["ask"]>>[0];
type Answer = Awaited<ReturnType<NonNullable<RulesDeps["ask"]>>>;
/** Jev's answer to the primary question. */
const pick = (choice: string, confidence = 0.9): Answer => ({ ok: true, answers: { primary: { type: "choice", choice, confidence } } });
const hang = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));

/** history: sender address → its counted outcomes; "@domain" → the rest of the domain's. */
function deps(results: unknown[], extra: Partial<RulesDeps> & { history?: Record<string, string[]> } = {}) {
  const asked: Asked[] = [];
  const lookups: { address: string; domain: string | null }[] = [];
  const { history = {}, ...rest } = extra;
  const value: RulesDeps = {
    runRules: async () => ({ ok: true, stdout: JSON.stringify({ results }) }),
    log: () => {},
    senderHistory: (key) => { lookups.push(key); return { address: history[key.address] ?? [], domain: key.domain ? history[`@${key.domain}`] ?? [] : [] }; },
    ask: async (input) => { asked.push(input); return { ok: false, error: "no Jev in this test" }; },
    ...rest,
  };
  return { deps: value, asked, lookups };
}
const cardResult = (id: string, rank?: string, address?: string, extra: Record<string, unknown> = {}) => ({ id, result: "card", card: card(address), ...(rank ? { rank } : {}), ...extra });

describe("ranking an email card's primary", () => {
  afterEach(() => vi.restoreAllMocks());

  it("publishes Archive first by default, and Send first on a card that shows a draft", () => {
    const payload = { from: { name: "Ines" }, subject: "s", received: T0, body: "b" };
    const plain = resolveActions({ kind: "email", payload });
    expect(plain.actions.map((action) => action.id)).toEqual(["archive", "draft", "forward", "snooze", "read", "wont_do"]);
    expect(plain.finish).toBe("archive");
    expect(RANK_DEFAULT).toBe("archive");
    const drafted = resolveActions({ kind: "email", payload: { ...payload, draft: { body: "Hi" } } });
    expect(drafted.actions.map((action) => action.id)).toEqual(["send", "archive", "forward", "snooze", "read", "wont_do"]);
    expect(drafted.finish).toBe("archive");
    // Whatever order the publisher listed (Signals' ranked cards too): a draft on the card means actions[0] is Send.
    const listed = resolveActions({ kind: "email", payload: { ...payload, draft: { body: "Hi" } }, actions: ["archive", "forward", "send", "read"] });
    expect(listed.actions[0]!.id).toBe("send");
    // A blank draft is no draft: Draft reply stays where it was listed.
    expect(resolveActions({ kind: "email", payload: { ...payload, draft: { body: " " } }, actions: ["archive", "send"] }).actions[0]!.id).toBe("archive");
  });

  it("ranks a card that shows a draft as fixed: Send first, no history read, no Jev", async () => {
    const run = deps([], { history: { "ines@northwind.example": ["archived", "archived", "archived"] } });
    const ranked = await rankCard("mail", event("1"), card(undefined, { draft: { body: "Sure" } }), { mode: "history+jev", domain: true }, run.deps);
    expect(ids(ranked.card.actions)[0]).toBe("send");
    expect(ranked.note).toBe("primary: send (draft)");
    expect(run.lookups).toEqual([]);
    expect(run.asked).toEqual([]);
  });

  it("leaves the card as published with ranking off (or no rank), reading no history and asking nobody", async () => {
    const run = deps([cardResult("1", "off"), cardResult("2")], { history: { "ines@northwind.example": ["sent", "sent", "sent"] } });
    const rulings = await rule("mail", config, [event("1"), event("2")], run.deps, T0);
    expect(ids(rulings.get("1")?.card?.actions)).toEqual(["archive", "send", "forward", "snooze", "read", "wont_do"]);
    expect(ids(rulings.get("2")?.card?.actions)[0]).toBe("archive");
    expect(rulings.get("1")?.note ?? "").not.toMatch(/primary/);
    expect(run.lookups).toEqual([]);
    expect(run.asked).toEqual([]);
  });

  it("puts the sender's clear winner first, from 3 counted closes or more", async () => {
    const run = deps([cardResult("1", "history+jev")], { history: { "ines@northwind.example": ["sent", "replied", "archived", "sent"] } });
    const ruling = (await rule("mail", config, [event("1")], run.deps, T0)).get("1")!;
    expect(ids(ruling.card?.actions)).toEqual(["send", "archive", "forward", "snooze", "read", "wont_do"]);
    expect(ruling.note).toMatch(/^primary: send \(sender history 3\/4\)/);
    expect(run.asked).toEqual([]);
    expect(ruling.card?.actions?.[0]).toEqual(script("send"));
  });

  it("needs a clear winner: too few closes or a split falls through; junk counts as Archive", () => {
    const all = new Set(["archive", "send", "forward", "read"]);
    expect(historyWinner(["sent", "sent"], all)).toBeNull();
    expect(historyWinner(["sent", "archived", "forwarded", "read"], all)).toBeNull();
    expect(historyWinner(["sent", "sent", "archived", "archived", "read"], all)).toBeNull();
    expect(historyWinner(["already_archived", "filed", "deleted", "junk"], all)).toEqual({ id: "archive", n: 4, of: 4 });
    expect(historyWinner(["forwarded", "forwarded", "forwarded"], new Set(["archive", "send"]))).toBeNull();
    expect(COUNTED_OUTCOMES).toEqual(expect.arrayContaining(["junk", "already_archived", "replied"]));
    expect(COUNTED_OUTCOMES).not.toContain("done");
  });

  it("uses the domain only for a sender with no counted closes, never a shared mail service's or the user's own", async () => {
    const domain = ["forwarded", "forwarded", "forwarded", "archived"];
    const run = deps([
      cardResult("1", "history"),
      cardResult("2", "history", "bo@northwind.example"),
      cardResult("3", "history", "friend@gmail.com"),
      cardResult("4", "history", "pat@home.example", { rankDomain: false }),
    ], {
      history: { "ines@northwind.example": [], "bo@northwind.example": ["sent"], "@northwind.example": domain, "@gmail.com": ["sent", "sent", "sent"], "@home.example": ["sent", "sent", "sent"] },
    });
    const rulings = await rule("mail", config, [event("1"), event("2", "bo@northwind.example"), event("3", "friend@gmail.com"), event("4", "pat@home.example")], run.deps, T0);
    // A new sender: the domain's winner.
    expect(ids(rulings.get("1")?.card?.actions)[0]).toBe("forward");
    expect(rulings.get("1")?.note).toMatch(/^primary: forward \(domain history 3\/4\)/);
    // A sender with one counted close of their own: no domain stand-in, so Archive.
    expect(ids(rulings.get("2")?.card?.actions)[0]).toBe("archive");
    expect(rulings.get("2")?.note).toMatch(/^primary: archive \(no history\)/);
    expect(ids(rulings.get("3")?.card?.actions)[0]).toBe("archive");
    expect(ids(rulings.get("4")?.card?.actions)[0]).toBe("archive");
    expect(run.lookups).toEqual([
      { address: "ines@northwind.example", domain: "northwind.example" },
      { address: "bo@northwind.example", domain: "northwind.example" },
      { address: "friend@gmail.com", domain: null },
      { address: "pat@home.example", domain: null },
    ]);
    expect(senderKeys(card("Friend@GMail.com") as never)).toEqual({ address: "friend@gmail.com", domain: null });
    // "history" never asks Jev.
    expect(run.asked).toEqual([]);
  });

  it("never puts Mark read first: a sender the user marks read still gets a card the feed takes, Archive first", async () => {
    // The user usually marks this sender's mail read (an Informed Delivery digest): history and Jev both favour Mark read.
    const history = { "ines@northwind.example": ["read", "read", "read", "already_read", "archived"] };
    const byHistory = deps([cardResult("1", "history")], { history });
    const withJev = deps([cardResult("2", "history+jev")], { history, ask: async (input) => { withJev.asked.push(input); return pick("read", 0.95); } });
    const rulings = new Map([...await rule("mail", config, [event("1")], byHistory.deps, T0), ...await rule("mail", config, [event("2")], withJev.deps, T0)]);
    for (const id of ["1", "2"]) {
      const ranked = rulings.get(id)!;
      expect(ids(ranked.card?.actions)).toEqual(["archive", "send", "forward", "snooze", "read", "wont_do"]);
      expect(ranked.note).toMatch(/^primary: archive /);
      // The feed's own check takes the ranked card.
      expect(() => validatePublish({ key: `k${id}`, ...ranked.card }, T0)).not.toThrow();
    }
    // Jev was asked (Mark read can't win the history), but Mark read wasn't an option, and its pick of it isn't taken.
    expect(Object.keys(withJev.asked[0]!.questions.primary!.criteria)).not.toContain("read");
    expect(rulings.get("2")!.note).toMatch(/^primary: archive \(Jev unsure\)/);
  });

  it("only ranks actions the feed takes as a primary", () => {
    for (const id of Object.keys(RANKABLE)) {
      const first = card(undefined, id === "send" ? { draft: { body: "Sure" } } : {});
      const actions = [first.actions.find((entry) => typeof entry !== "string" && entry.id === id)!, ...first.actions.filter((entry) => typeof entry === "string" || entry.id !== id)];
      expect(() => validatePublish({ key: id, ...first, actions }, T0), id).not.toThrow();
    }
    // Mark read first is what the feed refuses.
    expect(() => validatePublish({ key: "read", ...card(), actions: [script("read"), script("archive"), "snooze", "wont_do"] }, T0)).toThrow(/only flags the item/);
  });

  it("asks Jev once among the card's rankable actions when there is no history, showing it no body", async () => {
    const run = deps([cardResult("1", "history+jev")], { ask: async (input) => { run.asked.push(input); return pick("forward", 0.8); } });
    const ruling = (await rule("mail", config, [event("1")], run.deps, T0)).get("1")!;
    expect(ids(ruling.card?.actions)).toEqual(["forward", "archive", "send", "snooze", "read", "wont_do"]);
    expect(ruling.note).toMatch(/^primary: forward \(Jev 80%\)/);
    expect(run.asked).toHaveLength(1);
    // Mark read is no option: it only flags the email, and the feed refuses it as a primary.
    expect(Object.keys(run.asked[0]!.questions.primary!.criteria)).toEqual(["archive", "send", "forward"]);
    expect(JSON.stringify(run.asked[0]!.state)).toMatch(/Renewal 1/);
    expect(JSON.stringify(run.asked)).not.toMatch(/secret/);
  });

  it("falls back to Archive when Jev fails, times out, is unsure or picks something the card lacks", async () => {
    // A card published Send first, to see Archive move up.
    const sendFirst = { ...card(), actions: [script("send"), script("archive"), script("forward"), "snooze", script("read"), "wont_do"] };
    const results = ["1", "2", "3", "4"].map((id) => ({ id, result: "card", card: sendFirst, rank: "history+jev" }));
    const answers: Record<string, (signal: AbortSignal) => Promise<Answer>> = {
      "1": async () => ({ ok: false, error: "provider down" }),
      "2": (signal) => hang(signal),
      "3": async () => pick("send", 0.4),
      "4": async () => pick("open"),
    };
    const run = deps(results, { rankTimeoutMs: 20, ask: (input, signal) => answers[/Renewal (\d)/.exec(JSON.stringify(input.state))![1]!]!(signal) });
    const rulings = await rule("mail", config, ["1", "2", "3", "4"].map((id) => event(id)), run.deps, T0);
    for (const id of ["1", "2", "3", "4"]) expect(ids(rulings.get(id)?.card?.actions)).toEqual(["archive", "send", "forward", "snooze", "read", "wont_do"]);
    expect(rulings.get("1")?.note).toMatch(/Jev failed/);
    expect(rulings.get("2")?.note).toMatch(/Jev failed/);
    expect(rulings.get("3")?.note).toMatch(/Jev unsure/);
    expect(rulings.get("4")?.note).toMatch(/Jev unsure/);
  });

  it("folds the primary into the routing ask: one call to Jev per email that answers, and never a second primary question", async () => {
    const ask = (rank: string) => ({ id: "x", result: "ask", question: "Needs the user?", options: { card: "Yes", drop: "No" }, card: card(), fallback: "card", rank });
    const answered = deps([{ ...ask("history+jev"), id: "1" }, { ...ask("history+jev"), id: "2" }], {
      ask: async (input) => {
        answered.asked.push(input);
        if (JSON.stringify(input.state).includes("Renewal 2")) return { ok: false, error: "provider down" };
        return { ok: true, answers: { route: { type: "choice", choice: "card", confidence: 0.9 }, primary: { type: "choice", choice: "forward", confidence: 0.8 } } };
      },
    });
    const rulings = await rule("mail", config, [event("1"), event("2")], answered.deps, T0);
    // Email 2's folded call failed at the provider: no second call, the ask's fallback.
    expect(answered.asked).toHaveLength(2);
    expect(answered.asked.map((input) => Object.keys(input.questions))).toEqual([["route", "primary"], ["route", "primary"]]);
    expect(ids(rulings.get("1")?.card?.actions)[0]).toBe("forward");
    expect(rulings.get("1")?.note).toMatch(/^primary: forward \(Jev 80%\); Jev: card/);
    // The ask failed and fell back to the card: Archive, without asking again.
    expect(rulings.get("2")).toMatchObject({ result: "card", rank: null });
    expect(ids(rulings.get("2")?.card?.actions)[0]).toBe("archive");

    // History decides: the routing ask carries no primary question.
    const known = deps([{ ...ask("history+jev"), id: "1" }], {
      history: { "ines@northwind.example": ["forwarded", "forwarded", "forwarded"] },
      ask: async (input) => { known.asked.push(input); return { ok: true, answers: { route: { type: "choice", choice: "card", confidence: 0.9 } } }; },
    });
    const byHistory = (await rule("mail", config, [event("1")], known.deps, T0)).get("1")!;
    expect(known.asked.map((input) => Object.keys(input.questions))).toEqual([["route"]]);
    expect(ids(byHistory.card?.actions)[0]).toBe("forward");
  });

  it("routes with Jev even when its answer to the folded primary is bad: the real checks refuse it, the route is asked alone", async () => {
    // Jev through the real System One client (its checkedAnswers), one provider, fetch staged.
    const bodies: { state: string; questions: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body)) as { state: string; questions: Record<string, unknown> };
      bodies.push(body);
      const route = { type: "choice", choice: "card", confidence: 0.9, probabilities: { card: 0.9, drop: 0.1 } };
      if (!body.questions.primary) return Response.json({ answers: { route } });
      // Event 1: the primary left out; event 2: an option the question doesn't have.
      return Response.json({ answers: body.state.includes("Renewal 1") ? { route } : { route, primary: { type: "choice", choice: "explode", confidence: 0.9, probabilities: { explode: 0.9 } } } });
    });
    const realJev: RulesDeps["ask"] = async (input, signal) => {
      try { return { ok: true, answers: (await askSystemOne({ zenApiKey: "k" }, { state: input.state, questions: input.questions }, signal, {})).answers }; } catch (error) { return { ok: false, error: (error as Error).message }; }
    };
    const ask = (id: string) => ({ id, result: "ask", question: "Needs the user?", options: { card: "Yes", drop: "No" }, card: card(), fallback: "drop", rank: "history+jev" });
    const run = deps([ask("1"), ask("2")], { ask: realJev });
    const rulings = await rule("mail", config, [event("1"), event("2")], run.deps, T0);
    for (const id of ["1", "2"]) {
      // Routed by Jev (not the "drop" fallback); the primary is Archive.
      expect(rulings.get(id)).toMatchObject({ result: "card", rank: null, note: expect.stringMatching(/^primary: archive \(Jev failed\); Jev: card \(90%\)$/) });
      expect(ids(rulings.get(id)?.card?.actions)[0]).toBe("archive");
    }
    // Each email: the folded call, then the route alone.
    expect(bodies.map((body) => Object.keys(body.questions).join("+")).sort()).toEqual(["route", "route", "route+primary", "route+primary"]);
  });

  it("doesn't ask the route again when the provider failed, through the real System One client", async () => {
    const bodies: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(JSON.parse(String(init!.body))); return new Response("down", { status: 503 }); });
    const realJev: RulesDeps["ask"] = async (input, signal) => {
      try { return { ok: true, answers: (await askSystemOne({ zenApiKey: "k" }, { state: input.state, questions: input.questions }, signal, {})).answers }; } catch (error) { return { ok: false, error: (error as Error).message }; }
    };
    const ask = { id: "1", result: "ask", question: "Needs the user?", options: { card: "Yes", drop: "No" }, card: card(), fallback: "drop", rank: "history+jev" };
    const ruling = (await rule("mail", config, [event("1")], deps([ask], { ask: realJev }).deps, T0)).get("1")!;
    expect(bodies).toHaveLength(1);
    expect(ruling.result).toBe("drop");
  });

  it("logs once when the sender history can't be read, and ranks as if there were none", async () => {
    const logs: string[] = [];
    const broken = (id: string) => deps([cardResult(id, "history")], { log: (text) => logs.push(text), senderHistory: () => { throw new Error("no such index: feed_items_email_domain (test)"); } }).deps;
    const first = (await rule("mail", config, [event("1"), event("2")], { ...broken("1"), runRules: async () => ({ ok: true, stdout: JSON.stringify({ results: [cardResult("1", "history"), cardResult("2", "history")] }) }) }, T0));
    await rule("mail", config, [event("3")], broken("3"), T0);
    expect(ids(first.get("1")?.card?.actions)[0]).toBe("archive");
    expect(first.get("2")?.note).toMatch(/^primary: archive \(no history\)/);
    expect(logs.filter((text) => /sender history couldn't be read.*no such index: feed_items_email_domain \(test\)/.test(text))).toHaveLength(1);
  });

  it("doesn't ask the route again when the folded call ran out of time", async () => {
    const ask = { id: "1", result: "ask", question: "Needs the user?", options: { card: "Yes", drop: "No" }, card: card(), fallback: "drop", rank: "history+jev" };
    const run = deps([ask], { askTimeoutMs: 20, ask: (input, signal) => { run.asked.push(input); return hang(signal); } });
    const ruling = (await rule("mail", config, [event("1")], run.deps, T0)).get("1")!;
    expect(run.asked).toHaveLength(1);
    expect(ruling.result).toBe("drop");
  });

  it("ranks only email cards with actions, and only as many as the source's cap still takes", async () => {
    const run = deps([
      { id: "0", result: "card", card: { ...card(), kind: "task", actions: ["complete"] }, rank: "history+jev" },
      cardResult("1", "history+jev"), cardResult("2", "history+jev"), cardResult("3", "history+jev"),
    ], { rankRoom: 3, ask: async (input) => { run.asked.push(input); return pick("send"); } });
    const rulings = await rule("mail", config, ["0", "1", "2", "3"].map((id) => event(id)), run.deps, T0);
    expect(rulings.get("0")?.rank).toBeNull();
    // The task card takes a slot too: 2 email cards ranked, the third would be capped.
    expect(run.asked).toHaveLength(2);
    expect(ids(rulings.get("1")?.card?.actions)[0]).toBe("send");
    expect(ids(rulings.get("2")?.card?.actions)[0]).toBe("send");
    expect(ids(rulings.get("3")?.card?.actions)[0]).toBe("archive");
    expect(rulings.get("3")?.note ?? "").not.toMatch(/primary/);
  });

  it("gives a batch one time budget: once spent, the rest get Archive at once", async () => {
    const many = Array.from({ length: ASK_CONCURRENCY * 3 }, (_, i) => String(i));
    const run = deps(many.map((id) => cardResult(id, "history+jev")), { rankBudgetMs: 60, rankTimeoutMs: 5_000, ask: (input, signal) => { run.asked.push(input); return hang(signal); } });
    const started = Date.now();
    const rulings = await rule("mail", config, many.map((id) => event(id)), run.deps, T0);
    expect(Date.now() - started).toBeLessThan(2_000);
    // Only the first round was asked; every card went out with Archive.
    expect(run.asked).toHaveLength(ASK_CONCURRENCY);
    expect([...rulings.values()].every((ruling) => ids(ruling.card?.actions)[0] === "archive" && /^primary: archive \(time budget\)/.test(ruling.note ?? ""))).toBe(true);
  });

  it("keeps the primary's note whole, however long the rule's note", async () => {
    const run = deps([cardResult("1", "history", undefined, { note: "x".repeat(200) })]);
    const note = (await rule("mail", config, [event("1")], run.deps, T0)).get("1")!.note!;
    expect(note.length).toBeLessThanOrEqual(200);
    expect(note).toMatch(/^primary: archive \(no history\); x+$/);
  });

  it("keeps ranking's questions to Jev within the concurrency cap", async () => {
    const many = Array.from({ length: ASK_CONCURRENCY * 3 }, (_, i) => String(i));
    let inFlight = 0;
    let most = 0;
    const run = deps(many.map((id) => cardResult(id, "history+jev")), {
      ask: async () => { inFlight++; most = Math.max(most, inFlight); await new Promise((resolve) => setTimeout(resolve, 10)); inFlight--; return pick("send"); },
    });
    const rulings = await rule("mail", config, many.map((id) => event(id)), run.deps, T0);
    expect(most).toBe(ASK_CONCURRENCY);
    expect([...rulings.values()].every((ruling) => ids(ruling.card?.actions)[0] === "send")).toBe(true);
  });
});

describe("FeedStore.emailSenderHistory", () => {
  const signals = { type: "plugin" as const, id: "signals", title: "Signals" };
  const ref = { type: "plugin" as const, id: "signals" };
  function setup() {
    const db = migratedSqlDb();
    const clock = { now: T0 };
    const store = new FeedStore(db, () => clock.now);
    const publish = (key: string, address: string, outcome: string | null, publisher = signals) => {
      clock.now += 1000;
      const spec = { key, kind: "email", title: "Mail", summary: "Mail", payload: { from: { name: "N", address }, subject: "s", received: T0, body: "b" }, actions: ["archive", "read"] };
      const result = store.publish("bot_main", publisher, validatePublish(spec, clock.now), { cap: 100, capGroup: null });
      if (result.status === "capped") throw new Error("capped");
      if (outcome) store.resolve(result.item.id, true, null, { closedAs: outcome });
    };
    return { db, store, publish };
  }

  it("answers the sender's and the rest of the domain's counted closes in one query, newest first, the limit counting only those", () => {
    const { store, publish } = setup();
    publish("a", "Ines@Northwind.example", "archived");
    publish("b", "ines@northwind.example", "sent");
    publish("c", "bo@northwind.example", "read");
    publish("d", "ines@northwind.example", null);
    publish("e", "ines@other.example", "forwarded");
    publish("f", "ines@northwind.example", "sent", { type: "plugin", id: "else", title: "Else" });
    // Closes that don't count (done, dismissed-like) never take a place under the limit.
    for (const key of ["g", "h", "i"]) publish(key, "ines@northwind.example", "done");
    const key = { address: "ines@northwind.example", domain: "northwind.example" };
    expect(store.emailSenderHistory("bot_main", ref, key, COUNTED_OUTCOMES, 0, 20)).toEqual({ address: ["sent", "archived"], domain: ["read"] });
    expect(store.emailSenderHistory("bot_main", ref, key, COUNTED_OUTCOMES, 0, 1)).toEqual({ address: ["sent"], domain: ["read"] });
    expect(store.emailSenderHistory("bot_main", ref, { ...key, domain: null }, COUNTED_OUTCOMES, 0, 20)).toEqual({ address: ["sent", "archived"], domain: [] });
    expect(store.emailSenderHistory("bot_main", ref, key, COUNTED_OUTCOMES, T0 + 1500, 20)).toEqual({ address: ["sent"], domain: ["read"] });
    expect(store.emailSenderHistory("bot_other", ref, key, COUNTED_OUTCOMES, 0, 20)).toEqual({ address: [], domain: [] });
  });

  it("seeks feed_items_email_domain with the domain and feed_items_email_sender without, and a payload that isn't JSON breaks neither the indexes nor the query", () => {
    const { db, store, publish } = setup();
    publish("a", "ines@northwind.example", "archived");
    publish("b", "friend@gmail.com", "sent");
    // The store's own statement, as it runs.
    const plan = (key: { address: string; domain: string | null }) => {
      const explained: string[] = [];
      const prepare = db.prepare.bind(db);
      (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
        if (sql.includes("ROW_NUMBER()")) {
          const params = { address: "a@b", ...(key.domain ? { domain: "b" } : {}), bot: "bot_main", since: 0, type: "plugin", id: "signals", outcomes: "[]", limit: 1 };
          explained.push(...(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as { detail: string }[]).map((row) => row.detail));
        }
        return prepare(sql);
      }) as typeof db.prepare;
      try { store.emailSenderHistory("bot_main", ref, key, COUNTED_OUTCOMES, 0, 20); } finally { (db as { prepare: typeof db.prepare }).prepare = prepare; }
      return explained.join("\n");
    };
    expect(plan({ address: "ines@northwind.example", domain: "northwind.example" })).toMatch(/SEARCH feed_items USING INDEX feed_items_email_domain \(bot_id=\? AND <expr>=\? AND closed_at>\?\)/);
    // A gmail.com sender: a seek on the sender, never a walk of gmail.com.
    expect(plan({ address: "friend@gmail.com", domain: null })).toMatch(/SEARCH feed_items USING INDEX feed_items_email_sender \(bot_id=\? AND <expr>=\? AND closed_at>\?\)/);
    expect(store.emailSenderHistory("bot_main", ref, { address: "friend@gmail.com", domain: null }, COUNTED_OUTCOMES, 0, 20)).toEqual({ address: ["sent"], domain: [] });
    db.prepare("UPDATE feed_items SET payload = 'not json' WHERE key = 'a'").run();
    expect(store.emailSenderHistory("bot_main", ref, { address: "ines@northwind.example", domain: "northwind.example" }, COUNTED_OUTCOMES, 0, 20)).toEqual({ address: [], domain: [] });
  });
});
