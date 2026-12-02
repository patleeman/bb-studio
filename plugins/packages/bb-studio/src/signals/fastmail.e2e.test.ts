// The Fastmail templates through the real Signals core: install them into a
// staged Signals folder, point them at a fake Fastmail (JMAP push for mail,
// CalDAV for calendars), and check what reaches the feed and the runners.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMock, ics, type MockFastmail } from "../../signals-templates/fastmail/test/mock-fastmail.mjs";
import { FeedService } from "../feed/service";
import { FeedStore } from "../feed/store";
import { ownerWaker } from "../server/signals-wiring";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import { SIGNALS_CALLBACK, SignalsService, WAKE_MARKER } from "./service";
import { scratchRoot, until } from "./test/fixtures";

const PLUGIN = "studio-signals";
const TEMPLATES = join(__dirname, "..", "..", "signals-templates", "fastmail");
const MIN = 60_000;
const HOUR = 60 * MIN;

let mock: MockFastmail | null = null;
const services: SignalsService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()));
  await mock?.close();
  mock = null;
});

const editJson = (path: string, change: (value: Record<string, unknown>) => void) => {
  const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  change(value);
  writeFileSync(path, JSON.stringify(value, null, 2));
};
const batchOf = (text: string) => JSON.parse(/```json signals-events\n([\s\S]*?)\n```/.exec(text)![1]!) as { id: string; kind: string; source: string }[];

describe("Fastmail templates through Signals", () => {
  it("mail wakes Comms, a stranger goes through Jev, 'starts soon' (Join) and invite (Accept) cards act, and stopping ends the push script", async () => {
    const fake = mock = await createMock();
    const root = scratchRoot();
    execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--comms", "run_comms", "--home", "run_home", "--user-name", "Alex", "--timezone", "UTC"]);
    const mailDir = join(root, "sources", "fastmail-mail");
    const calDir = join(root, "sources", "fastmail-calendar");
    writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${fake.token}\n`, { mode: 0o600 });
    writeFileSync(join(root, "caldav.env"), `FASTMAIL_USERNAME=${fake.user}\nFASTMAIL_CALDAV_APP_PASSWORD=${fake.password}\n`, { mode: 0o600 });
    editJson(join(mailDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "api.env"), sessionUrl: fake.sessionUrl, heartbeatSeconds: 1 }));
    // Join opens the call link with settings.openCommand: a recorder instead of the browser.
    const opener = join(root, "opener");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$1" > "${join(root, "opened.txt")}"\n`, { mode: 0o755 });
    editJson(join(calDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "caldav.env"), caldavUrl: fake.base, invites: "card", openCommand: [opener] }));
    // No quiet hours in the test: they'd hold the normal-priority wakes.
    for (const dir of [mailDir, calDir]) editJson(join(dir, "source.json"), (s) => { delete s.quietHours; });

    // Before Signals starts: the user wrote to a friend (the correspondents cache learns it).
    fake.addEmail({ id: "S1", mailboxIds: { "mb-sent": true }, from: [{ email: fake.user }], to: [{ name: "Friend", email: "friend@example.test" }] });

    const db = migratedSqlDb();
    const engine = new TriggerEngine(db);
    const feedStore = new FeedStore(db);
    const sent: { threadId: string; text: string }[] = [];
    const asked: unknown[] = [];
    let signals: SignalsService | null = null;
    const feed = new FeedService({
      store: feedStore, triggers: engine,
      botForThread: () => null, defaultBot: () => "bot_main", botExists: (id) => id === "bot_main",
      threadTitle: () => "t", pluginTitle: (id) => (id === PLUGIN ? "Signals" : id),
      sendToThread: async () => {},
      callPlugin: async (_pluginId, _method, input) => { void signals!.callback(input, "bot_main"); },
      changed: () => {},
    });
    const runners = { byId: (id: string) => (id === "run_comms" || id === "run_home" ? { id, name: id, botId: "bot_main", threadId: `thr_${id}` } : null), liveThread: async (id: string) => `thr_${id}` };
    signals = new SignalsService({
      db, root,
      feed: {
        publish: async (spec, botId, capGroup) => {
          const result = await feed.publishFromStudio(PLUGIN, spec, SIGNALS_CALLBACK, botId ?? undefined, capGroup);
          return result.status === "capped" ? { status: "capped" } : { status: result.status, item: result.item };
        },
        resolve: (key, ok, note, botId) => { feed.resolveFromPlugin(PLUGIN, key, ok, note, botId ?? undefined); },
      },
      wake: ownerWaker({ runners, threadGone: async () => false, send: async (threadId, text) => { sent.push({ threadId, text }); } }),
      // Jev, staged: a confident "FYI only".
      ask: async (input) => { asked.push(input); return { ok: true, answers: { route: { type: "choice", choice: "digest", confidence: 0.9 } } }; },
      defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
      timing: { batchMs: 30, wakeBatchMs: 300, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 300 },
    });
    services.push(signals);
    await signals.start();

    // Both sources come up: the push connection is open, the calendar has its first positions.
    await until(() => fake.clientCount() > 0 && existsSync(join(mailDir, "state", "correspondents.json")), 10_000, "mail connected");
    await until(() => existsSync(join(calDir, "cursor.json")), 10_000, "calendar cursor");
    expect(signals.overview(10).sources.find((s) => s.id === "fastmail-mail")).toMatchObject({ connected: true });

    // Mail: a friend wakes Comms; a newsletter drops; a stranger goes to Jev, who says digest.
    fake.addEmail({ id: "E1", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Dinner?", preview: "Are you free Friday" });
    fake.addEmail({ id: "E2", from: [{ name: "Shop", email: "deals@shop.example.test" }], subject: "Sale", "header:List-Id:asText": "<deals.shop.example.test>" });
    fake.addEmail({ id: "E3", from: [{ name: "Stranger", email: "someone@example.test" }], subject: "Quick question" });
    await until(() => sent.some((m) => m.threadId === "thr_run_comms"), 10_000, "Comms woken");
    await until(() => signals!.store.get("fastmail-mail", "mail:E3")?.status === "done", 10_000, "E3 handled");
    const toComms = sent.filter((m) => m.threadId === "thr_run_comms");
    expect(toComms[0]!.text.startsWith(WAKE_MARKER)).toBe(true);
    expect(toComms.flatMap((m) => batchOf(m.text)).map((e) => [e.id, e.kind])).toEqual([["mail:E1", "mail.new"]]);
    expect(signals.store.get("fastmail-mail", "mail:E2")).toMatchObject({ result: "drop" });
    expect(signals.store.get("fastmail-mail", "mail:E3")).toMatchObject({ result: "digest" });
    expect(JSON.stringify(asked)).toMatch(/Does this need Alex\?/);
    expect(JSON.stringify(asked)).not.toMatch(/Are you free Friday/); // Jev sees only kind, from, summary and at of the event asked about

    // Calendar: an event starting in 8 minutes and an invite in 3 hours.
    const now = Date.now();
    fake.setEvent("personal", "standup.ics", ics({ uid: "standup", summary: "Standup", start: now + 8 * MIN, end: now + 23 * MIN, created: now, description: "https://meet.google.com/aaa-bbbb-ccc" }));
    fake.setEvent("work", "invite.ics", ics({ uid: "inv-1", summary: "Pitch review", start: now + 3 * HOUR, end: now + 4 * HOUR, created: now,
      organizer: { name: "Org Person", address: "org@example.test" }, attendees: [{ name: "User", address: fake.user }] }));
    const open = () => feedStore.openOf({ type: "plugin", id: PLUGIN });
    await until(() => open().some((i) => i.kind === "event") && open().some((i) => i.kind === "invite"), 10_000, "calendar cards");
    // The new event within 2 h also wakes Home, urgent.
    await until(() => sent.some((m) => m.threadId === "thr_run_home"), 5000, "Home woken");
    expect(sent.filter((m) => m.threadId === "thr_run_home").flatMap((m) => batchOf(m.text)).map((e) => e.kind)).toContain("cal.new");

    // "Starts in 10 minutes": Join runs the action script, which opens the call (a recorder here).
    const soon = open().find((i) => i.kind === "event")!;
    expect(soon.title).toBe("Standup in 8 min");
    expect(soon.primary).toMatchObject({ id: "join", label: "Join" });
    expect(soon.secondary.map((a) => [a.id, a.href])).toEqual([["open-link", "https://meet.google.com/aaa-bbbb-ccc"]]);
    await feed.act(soon.id, "join");
    await until(() => feedStore.get(soon.id)?.state === "done", 8000, "soon card resolved");
    expect(feedStore.get(soon.id)?.outcome).toMatchObject({ ok: true, note: "Opened the call on the Mac" });
    expect(readFileSync(join(root, "opened.txt"), "utf8")).toBe("https://meet.google.com/aaa-bbbb-ccc");

    // The invite card: Accept answers through CalDAV.
    const invite = open().find((i) => i.kind === "invite")!;
    expect(invite.title).toBe("Invite: Pitch review");
    await feed.act(invite.id, "accept");
    await until(() => feedStore.get(invite.id)?.state === "done", 8000, "invite resolved");
    expect(feedStore.get(invite.id)?.outcome).toMatchObject({ ok: true, note: "Accepted; Org Person gets the reply" });
    expect(fake.puts.map((p) => p.data).join("")).toMatch(new RegExp(`PARTSTAT=ACCEPTED:mailto:${fake.user}`));

    // Stopping Signals closes the push script's stdin: it exits and its connection closes.
    await signals.dispose();
    services.length = 0;
    await until(() => fake.clientCount() === 0, 5000, "push script gone");
  }, 60_000);
});
