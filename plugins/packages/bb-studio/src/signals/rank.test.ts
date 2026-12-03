import { describe, expect, it } from "vitest";
import { resolveActions } from "../feed/actions";
import { FeedStore } from "../feed/store";
import { validatePublish } from "../feed/validate";
import { migratedSqlDb } from "../test/migrated-db";
import { sourceConfigSchema } from "./config";
import { historyWinner, RANK_DEFAULT, senderKeys } from "./rank";
import { ASK_CONCURRENCY, rule, type RulesDeps } from "./rules";

const T0 = Date.UTC(2026, 11, 1, 15, 0);
const config = sourceConfigSchema.parse({ mode: "push", command: ["x"], owner: "run_comms" });
const event = (id: string, address = "ines@northwind.example") => ({
  source: "mail", kind: "mail.new", id, at: T0, from: { name: "Ines", address }, summary: `Ines: Renewal ${id} — Could you confirm`, link: null,
  data: { text: "the whole body, secret" },
});
const script = (id: string) => ({ id, type: "script", script: "mail" });
/** The Fastmail template's email card, Archive first. */
const card = (address = "ines@northwind.example") => ({
  kind: "email", title: "Ines: Renewal", summary: "Renewal",
  payload: { from: { name: "Ines", address }, subject: "Renewal", received: T0, body: "the whole body, secret" },
  actions: [script("archive"), script("send"), script("forward"), "snooze", script("read"), "wont_do"], finish: "archive",
});
const ids = (actions: unknown[] | undefined) => (actions ?? []).map((entry) => (typeof entry === "string" ? entry : (entry as { id: string }).id));
type Asked = Parameters<NonNullable<RulesDeps["ask"]>>[0];

function deps(results: unknown[], extra: Partial<RulesDeps> & { history?: Record<string, string[]> } = {}) {
  const asked: Asked[] = [];
  const lookups: string[] = [];
  const { history = {}, ...rest } = extra;
  const value: RulesDeps = {
    runRules: async () => ({ ok: true, stdout: JSON.stringify({ results }) }),
    log: () => {},
    senderOutcomes: (key) => { const name = "address" in key ? key.address : `@${key.domain}`; lookups.push(name); return history[name] ?? []; },
    ask: async (input) => { asked.push(input); return { ok: false, error: "no Jev in this test" }; },
    ...rest,
  };
  return { deps: value, asked, lookups };
}
const cardResult = (id: string, rank?: string, address?: string) => ({ id, result: "card", card: card(address), ...(rank ? { rank } : {}) });

describe("ranking an email card's primary", () => {
  it("publishes Archive first by default: the feed's email defaults and the template's card", () => {
    const resolved = resolveActions({ kind: "email", payload: { from: { name: "Ines" }, subject: "s", received: T0, body: "b", draft: { body: "Hi" } } });
    expect(resolved.actions.map((action) => action.id)).toEqual(["archive", "send", "forward", "snooze", "read", "wont_do"]);
    expect(resolved.finish).toBe("archive");
    expect(RANK_DEFAULT).toBe("archive");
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

  it("puts the sender's clear winner first, from 3 closes or more", async () => {
    const run = deps([cardResult("1", "history+jev")], { history: { "ines@northwind.example": ["sent", "replied", "archived", "sent"] } });
    const ruling = (await rule("mail", config, [event("1")], run.deps, T0)).get("1")!;
    expect(ids(ruling.card?.actions)).toEqual(["send", "archive", "forward", "snooze", "read", "wont_do"]);
    expect(ruling.note).toMatch(/primary: send \(sender history 3\/4\)/);
    expect(run.asked).toEqual([]);
    // The card's own action moves, as it was (its script and fields).
    expect(ruling.card?.actions?.[0]).toEqual(script("send"));
  });

  it("needs a clear winner: too few closes or a split falls through", () => {
    const all = new Set(["archive", "send", "forward", "read"]);
    expect(historyWinner(["sent", "sent"], all)).toBeNull();
    expect(historyWinner(["sent", "archived", "forwarded", "read"], all)).toBeNull();
    expect(historyWinner(["sent", "sent", "archived", "archived", "read"], all)).toBeNull();
    expect(historyWinner(["read", "read", "read", "dismissed", "done", "wont_do"], all)).toEqual({ id: "read", n: 3, of: 3 });
    expect(historyWinner(["already_archived", "filed", "deleted"], all)).toEqual({ id: "archive", n: 3, of: 3 });
    // Only an action the card has wins.
    expect(historyWinner(["forwarded", "forwarded", "forwarded"], new Set(["archive", "send"]))).toBeNull();
  });

  it("falls back to the sender's domain, never a shared mail service's", async () => {
    const run = deps([cardResult("1", "history"), cardResult("2", "history", "friend@gmail.com")], {
      history: { "ines@northwind.example": ["sent"], "@northwind.example": ["forwarded", "forwarded", "forwarded", "archived"], "@gmail.com": ["sent", "sent", "sent"] },
    });
    const rulings = await rule("mail", config, [event("1"), event("2", "friend@gmail.com")], run.deps, T0);
    expect(ids(rulings.get("1")?.card?.actions)[0]).toBe("forward");
    expect(rulings.get("1")?.note).toMatch(/domain history 3\/4/);
    expect(ids(rulings.get("2")?.card?.actions)[0]).toBe("archive");
    expect(run.lookups).toEqual(["ines@northwind.example", "@northwind.example", "friend@gmail.com"]);
    expect(senderKeys(card("Friend@GMail.com") as never)).toEqual({ address: "friend@gmail.com", domain: null });
    // "history" never asks Jev.
    expect(run.asked).toEqual([]);
  });

  it("asks Jev once among the card's rankable actions when there is no history, showing it no body", async () => {
    const run = deps([cardResult("1", "history+jev")], {
      ask: async (input) => { run.asked.push(input); return { ok: true, answers: { primary: { type: "choice", choice: "read", confidence: 0.8 } } }; },
    });
    const ruling = (await rule("mail", config, [event("1")], run.deps, T0)).get("1")!;
    expect(ids(ruling.card?.actions)).toEqual(["read", "archive", "send", "forward", "snooze", "wont_do"]);
    expect(ruling.note).toMatch(/primary: read \(Jev 80%\)/);
    expect(run.asked).toHaveLength(1);
    expect(Object.keys(run.asked[0]!.questions.primary!.criteria)).toEqual(["archive", "send", "forward", "read"]);
    expect(JSON.stringify(run.asked[0]!.state)).toMatch(/Renewal 1/);
    expect(JSON.stringify(run.asked)).not.toMatch(/secret/);
  });

  it("falls back to Archive when Jev fails, times out, is unsure or picks something the card lacks", async () => {
    // A card published Send first, to see Archive move up.
    const sendFirst = { ...card(), actions: [script("send"), script("archive"), script("forward"), "snooze", script("read"), "wont_do"] };
    const results = ["1", "2", "3", "4"].map((id) => ({ id, result: "card", card: sendFirst, rank: "history+jev" }));
    const answers: Record<string, () => Promise<Awaited<ReturnType<NonNullable<RulesDeps["ask"]>>>>> = {
      "1": async () => ({ ok: false, error: "provider down" }),
      "2": () => new Promise(() => {}),
      "3": async () => ({ ok: true, answers: { primary: { type: "choice", choice: "send", confidence: 0.4 } } }),
      "4": async () => ({ ok: true, answers: { primary: { type: "choice", choice: "open", confidence: 0.9 } } }),
    };
    const run = deps(results, {
      rankTimeoutMs: 20,
      ask: (input, signal) => {
        const id = /Renewal (\d)/.exec(JSON.stringify(input.state))![1]!;
        return Promise.race([answers[id]!(), new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("timed out"))))]);
      },
    });
    const rulings = await rule("mail", config, ["1", "2", "3", "4"].map((id) => event(id)), run.deps, T0);
    for (const id of ["1", "2", "3", "4"]) expect(ids(rulings.get(id)?.card?.actions)).toEqual(["archive", "send", "forward", "snooze", "read", "wont_do"]);
    expect(rulings.get("1")?.note).toMatch(/Jev failed/);
    expect(rulings.get("2")?.note).toMatch(/Jev failed/);
    expect(rulings.get("3")?.note).toMatch(/Jev unsure/);
    expect(rulings.get("4")?.note).toMatch(/Jev unsure/);
  });

  it("ranks only email cards with actions, and a card a routing ask settled on", async () => {
    const run = deps([
      { id: "1", result: "card", card: { ...card(), kind: "task", actions: ["complete"] }, rank: "history+jev" },
      { id: "2", result: "ask", question: "Needs the user?", options: { card: "Yes", drop: "No" }, card: card(), fallback: "digest", rank: "history" },
    ], {
      history: { "ines@northwind.example": ["read", "read", "read"] },
      ask: async () => ({ ok: true, answers: { route: { type: "choice", choice: "card", confidence: 0.9 } } }),
    });
    const rulings = await rule("mail", config, [event("1"), event("2")], run.deps, T0);
    expect(rulings.get("1")?.rank).toBe("off");
    expect(ids(rulings.get("2")?.card?.actions)[0]).toBe("read");
    expect(rulings.get("2")?.note).toMatch(/Jev: card.*; primary: read/);
  });

  it("keeps ranking's questions to Jev within the concurrency cap", async () => {
    const many = Array.from({ length: ASK_CONCURRENCY * 3 }, (_, i) => String(i));
    let inFlight = 0;
    let most = 0;
    const run = deps(many.map((id) => cardResult(id, "history+jev")), {
      ask: async () => { inFlight++; most = Math.max(most, inFlight); await new Promise((resolve) => setTimeout(resolve, 10)); inFlight--; return { ok: true, answers: { primary: { type: "choice", choice: "send", confidence: 0.9 } } }; },
    });
    const rulings = await rule("mail", config, many.map((id) => event(id)), run.deps, T0);
    expect(most).toBe(ASK_CONCURRENCY);
    expect([...rulings.values()].every((ruling) => ids(ruling.card?.actions)[0] === "send")).toBe(true);
  });
});

describe("FeedStore.senderOutcomes", () => {
  it("answers how a publisher's email cards from a sender or domain were done, newest first", () => {
    const db = migratedSqlDb();
    const clock = { now: T0 };
    const store = new FeedStore(db, () => clock.now);
    const signals = { type: "plugin" as const, id: "signals", title: "Signals" };
    const publish = (key: string, address: string, outcome: string | null, publisher = signals, kind = "email") => {
      clock.now += 1000;
      const spec = kind === "email"
        ? { key, kind, title: "Mail", summary: "Mail", payload: { from: { name: "N", address }, subject: "s", received: T0, body: "b" }, actions: ["archive", "read"] }
        : { key, kind, title: "Task", summary: "Task", payload: { text: "t" } };
      const result = store.publish("bot_main", publisher, validatePublish(spec, clock.now), { cap: 100, capGroup: null });
      if (result.status === "capped") throw new Error("capped");
      if (outcome) store.resolve(result.item.id, true, null, { closedAs: outcome });
    };
    publish("a", "Ines@Northwind.example", "archived");
    publish("b", "ines@northwind.example", "sent");
    publish("c", "bo@northwind.example", "read");
    publish("d", "ines@northwind.example", null);
    publish("e", "ines@other.example", "forwarded");
    publish("f", "ines@northwind.example", "sent", { type: "plugin", id: "else", title: "Else" });
    const ref = { type: "plugin" as const, id: "signals" };
    expect(store.senderOutcomes("bot_main", ref, "email", { address: "ines@northwind.example" }, 0, 20)).toEqual(["sent", "archived"]);
    expect(store.senderOutcomes("bot_main", ref, "email", { domain: "northwind.example" }, 0, 20)).toEqual(["read", "sent", "archived"]);
    expect(store.senderOutcomes("bot_main", ref, "email", { domain: "northwind.example" }, 0, 1)).toEqual(["read"]);
    expect(store.senderOutcomes("bot_main", ref, "email", { address: "ines@northwind.example" }, T0 + 1500, 20)).toEqual(["sent"]);
    expect(store.senderOutcomes("bot_other", ref, "email", { address: "ines@northwind.example" }, 0, 20)).toEqual([]);
  });
});
