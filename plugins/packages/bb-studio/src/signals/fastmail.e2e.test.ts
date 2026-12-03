// The Fastmail templates through the real Signals core: install them into a
// staged Signals folder, point them at a fake Fastmail (JMAP push for mail,
// CalDAV for calendars), and check what reaches the feed and the runners.
import { COUNTED_OUTCOMES } from "./rank";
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

/** Signals and the feed as Studio wires them (src/server/signals-wiring.ts), with Comms and Home staged as runners. */
async function wire(root: string) {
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
      item: (key, botId) => feedStore.byKey(botId ?? "bot_main", { type: "plugin", id: PLUGIN }, key),
      handled: async (entries, botId) => { await feed.handledFromPlugin(PLUGIN, entries, null, botId); },
      filters: (parts) => feed.filtersFromStudio(PLUGIN, parts),
      resolve: (key, ok, note, botId, keepOpen, outcome) => { feed.resolveFromPlugin(PLUGIN, key, ok, note, botId ?? undefined, keepOpen ?? false, outcome); },
      read: (key, botId) => { const item = feedStore.byKey(botId ?? "bot_main", { type: "plugin", id: PLUGIN }, key); if (item) feed.read(item.id, false); },
      snooze: (key, botId, until) => { const item = feedStore.byKey(botId ?? "bot_main", { type: "plugin", id: PLUGIN }, key); if (item) feed.snooze(item.id, until); },
      senderHistory: (botId, key, outcomes, since, limit) => feedStore.emailSenderHistory(botId ?? "bot_main", { type: "plugin", id: PLUGIN }, key, outcomes, since, limit),
      openCount: (prefix, botId) => feedStore.openCount(botId ?? "bot_main", { type: "plugin", id: PLUGIN }, prefix),
      openItems: (prefix, botId, limit) => feedStore.openOf({ type: "plugin", id: PLUGIN }).filter((i) => i.botId === (botId ?? "bot_main") && i.key.startsWith(prefix)).slice(0, limit),
    },
    wake: ownerWaker({ runners, threadGone: async () => false, send: async (threadId, text) => { sent.push({ threadId, text }); } }),
    // Jev, staged: a confident "FYI only"; for an email card's primary, an unsure Reply.
    ask: async (input) => {
      asked.push(input);
      return { ok: true, answers: input.questions.primary ? { primary: { type: "choice", choice: "send", confidence: 0.3 } } : { route: { type: "choice", choice: "digest", confidence: 0.9 } } };
    },
    defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    timing: { batchMs: 30, wakeBatchMs: 300, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 300 },
  });
  const service = signals;
  feed.setScriptRunner(PLUGIN, (call) => service.runScriptAction(call));
  feed.setLookupRunner(PLUGIN, (call) => service.runLookup(call));
  services.push(service);
  await service.start();
  return { signals: service, feed, feedStore, sent, asked };
}

describe("Fastmail templates through Signals", () => {
  it("mail wakes Comms, a stranger goes through Jev, the 'starts soon' card's primary is its call link, the invite card's Accept acts, and stopping ends the push script", async () => {
    const fake = mock = await createMock();
    const root = scratchRoot();
    execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--comms", "run_comms", "--home", "run_home", "--user-name", "Alex", "--timezone", "UTC"]);
    const mailDir = join(root, "sources", "fastmail-mail");
    const calDir = join(root, "sources", "fastmail-calendar");
    writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${fake.token}\n`, { mode: 0o600 });
    writeFileSync(join(root, "caldav.env"), `FASTMAIL_USERNAME=${fake.user}\nFASTMAIL_CALDAV_APP_PASSWORD=${fake.password}\n`, { mode: 0o600 });
    // Mail that needs the user wakes Comms here (mailCards off); the email card path is its own test.
    editJson(join(mailDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "api.env"), sessionUrl: fake.sessionUrl, heartbeatSeconds: 1, mailCards: false }));
    editJson(join(calDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "caldav.env"), caldavUrl: fake.base, invites: "card", meetingCards: false }));
    // No quiet hours in the test: they'd hold the normal-priority wakes.
    for (const dir of [mailDir, calDir]) editJson(join(dir, "source.json"), (s) => { delete s.quietHours; });

    // Before Signals starts: the user wrote to a friend (the correspondents cache learns it).
    fake.addEmail({ id: "S1", mailboxIds: { "mb-sent": true }, from: [{ email: fake.user }], to: [{ name: "Friend", email: "friend@example.test" }] });

    const { signals, feed, feedStore, sent, asked } = await wire(root);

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

    // "Starts in 10 minutes": the primary is the call link itself. The app opens it on the device
    // showing the card and runs it, which closes the item as done; nothing goes to Signals.
    const soon = open().find((i) => i.kind === "event")!;
    expect(soon.title).toBe("Standup in 8 min");
    expect(soon.primary).toEqual({ id: "join", label: "Join", href: "https://meet.google.com/aaa-bbbb-ccc" });
    expect(soon.secondary).toEqual([]);
    expect(soon.actions[0]).toMatchObject({ id: "join", type: "link", outcome: "done" });
    await feed.act(soon.id, "join");
    expect(feedStore.get(soon.id)).toMatchObject({ state: "done", closedAs: "done", working: null });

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

  it("email cards act on the mail: Draft reply asks Comms, Send reply sends once, Archive and Forward (with a contacts lookup) run the source's script", async () => {
    const fake = mock = await createMock();
    const root = scratchRoot();
    execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--comms", "run_comms", "--home", "run_home", "--user-name", "Alex", "--timezone", "UTC"]);
    const mailDir = join(root, "sources", "fastmail-mail");
    writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${fake.token}\n`, { mode: 0o600 });
    writeFileSync(join(root, "actions.env"), `FASTMAIL_ACTIONS_TOKEN=${fake.writeToken}\n`, { mode: 0o600 });
    // mailCards on, as once `live-check mail-actions` says the actions token is ready; mailFilter "rules", so a card wakes no one until Draft reply.
    editJson(join(mailDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "api.env"), actionsCredentialsFile: join(root, "actions.env"), sessionUrl: fake.sessionUrl, heartbeatSeconds: 1, mailCards: true, mailFilter: "rules" }));
    editJson(join(mailDir, "source.json"), (s) => { delete s.quietHours; });
    editJson(join(root, "sources", "fastmail-calendar", "source.json"), (s) => { s.enabled = false; });
    fake.addEmail({ id: "S1", mailboxIds: { "mb-sent": true }, from: [{ email: fake.user }], to: [{ name: "Friend", email: "friend@example.test" }] });

    const { signals, feed, feedStore, sent } = await wire(root);
    await until(() => fake.clientCount() > 0 && existsSync(join(mailDir, "state", "correspondents.json")), 10_000, "mail connected");
    const open = () => feedStore.openOf({ type: "plugin", id: PLUGIN }).filter((i) => i.kind === "email");
    const cardFor = async (emailId: string) => {
      await until(() => open().some((i) => (i.payload as { mail?: { emailId?: string } }).mail?.emailId === emailId), 10_000, `card for ${emailId}`);
      return open().find((i) => (i.payload as { mail?: { emailId?: string } }).mail?.emailId === emailId)!;
    };

    // A friend's mail is a card, not a wake: Archive first and the finish (Jev unsure, no history), then Draft reply (no draft yet).
    fake.addEmail({ id: "E1", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Dinner?", preview: "Are you free Friday", body: "Are you free Friday?" });
    const card = await cardFor("E1");
    expect(card.actions.map((a) => [a.id, a.type])).toEqual([["archive", "script"], ["draft", "agent"], ["forward", "script"], ["snooze", "snooze"], ["read", "script"], ["wont_do", "close"]]);
    expect(card.finish).toBe("archive");
    expect(sent.filter((m) => m.threadId === "thr_run_comms")).toEqual([]);

    // Draft reply wakes Comms with the card; its draft comes back on the card, which stays open.
    await feed.act(card.id, "draft");
    await until(() => sent.some((m) => m.threadId === "thr_run_comms"), 8000, "Comms asked for a draft");
    expect(sent.find((m) => m.threadId === "thr_run_comms")!.text).toContain(`"key": "${card.key}"`);
    expect(await signals.attachDraft(card.key, { body: "Friday works." }, async (owner) => owner === "run_comms")).toMatchObject({ ok: true });
    const drafted = feedStore.get(card.id)!;
    expect(drafted).toMatchObject({ closedAs: null, working: null, payload: { draft: { body: "Friday works." } } });
    // The card shows a draft: Send reply leads now.
    expect(drafted.actions[0]).toMatchObject({ id: "send", type: "script", script: "mail" });
    expect(drafted.actions[1]).toMatchObject({ id: "archive" });

    // Send reply runs actions/mail with the user's edit: one reply goes out and the card closes as sent.
    await feed.act(card.id, "send", { "draft.body": "Friday works, 7pm?" });
    await until(() => feedStore.get(card.id)?.closedAs != null, 15_000, "sent");
    expect(feedStore.get(card.id)).toMatchObject({ closedAs: "sent" });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ emailId: expect.any(String), to: ["friend@example.test"], subject: "Re: Dinner?" });
    expect(fake.sent[0]!.body).toContain("Friday works, 7pm?");

    // Archive and Forward on the next card: the script acts on Fastmail and the card closes with its outcome.
    fake.addEmail({ id: "E2", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Photos", body: "From the trip" });
    const photos = await cardFor("E2");
    // Forward's field looks up the Fastmail contacts (the actions token's ContactCard) as the user types.
    fake.addContact({ name: { full: "Kim Example" }, emails: { w: { address: "kim@example.test" } } });
    expect(await feed.searchRecipients(photos.id, "forward", "kim")).toEqual({ people: [{ name: "Kim Example", address: "kim@example.test" }], available: true, note: null });
    await feed.act(photos.id, "forward", {}, { forward: { to: [{ address: "kim@example.test" }], note: "FYI" } });
    await until(() => feedStore.get(photos.id)?.closedAs != null, 15_000, "forwarded");
    expect(feedStore.get(photos.id)).toMatchObject({ closedAs: "forwarded" });
    expect(fake.sent.at(-1)).toMatchObject({ to: ["kim@example.test"], subject: "Fwd: Photos" });

    fake.addEmail({ id: "E3", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Old thread" });
    const old = await cardFor("E3");
    await feed.act(old.id, "archive");
    await until(() => feedStore.get(old.id)?.closedAs != null, 15_000, "archived");
    expect(feedStore.get(old.id)).toMatchObject({ closedAs: "archived" });
    expect(fake.email("E3")).toMatchObject({ mailboxIds: { "mb-archive": true } });
    // How the user closed the friend's cards is the sender's history for ranking (no winner yet: one each).
    expect(feedStore.emailSenderHistory("bot_main", { type: "plugin", id: PLUGIN }, { address: "friend@example.test", domain: "example.test" }, COUNTED_OUTCOMES, 0, 20)).toEqual({ address: ["archived", "forwarded", "sent"], domain: [] });
  }, 60_000);

  it("mailFilter \"none\": every email is a card at once, and mail from a known correspondent also wakes Comms, who puts a draft on its card", async () => {
    const fake = mock = await createMock();
    const root = scratchRoot();
    execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--comms", "run_comms", "--home", "run_home", "--user-name", "Alex", "--timezone", "UTC"]);
    const mailDir = join(root, "sources", "fastmail-mail");
    writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${fake.token}\n`, { mode: 0o600 });
    // mailCards on and no mailFilter set: "none". The template's quiet hours stay; the source's are put around now, so cards show and the wake waits.
    editJson(join(mailDir, "settings.json"), (s) => { Object.assign(s, { credentialsFile: join(root, "api.env"), sessionUrl: fake.sessionUrl, heartbeatSeconds: 1, mailCards: true }); delete s.mailFilter; });
    const source = JSON.parse(readFileSync(join(mailDir, "source.json"), "utf8")) as { cardCap?: number };
    expect(source.cardCap).toBe(500);
    const hour = new Date().getUTCHours();
    const pad = (n: number) => String((n + 24) % 24).padStart(2, "0");
    editJson(join(mailDir, "source.json"), (s) => { s.quietHours = { start: `${pad(hour - 1)}:00`, end: `${pad(hour + 1)}:00`, timezone: "UTC" }; });
    editJson(join(root, "sources", "fastmail-calendar", "source.json"), (s) => { s.enabled = false; });
    fake.addEmail({ id: "S1", mailboxIds: { "mb-sent": true }, from: [{ email: fake.user }], to: [{ name: "Friend", email: "friend@example.test" }] });

    const { signals, feedStore, sent, asked } = await wire(root);
    await until(() => fake.clientCount() > 0 && existsSync(join(mailDir, "state", "correspondents.json")), 10_000, "mail connected");
    const open = () => feedStore.openOf({ type: "plugin", id: PLUGIN }).filter((i) => i.kind === "email");

    // A friend's mail and a newsletter: both are cards, in quiet hours too; no Jev, no digest, no push of the card.
    fake.addEmail({ id: "E1", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Dinner?", body: "Are you free Friday?" });
    fake.addEmail({ id: "E2", from: [{ name: "Shop", email: "news@shop.example.test" }], subject: "Sale", "header:List-Unsubscribe": " <mailto:u@shop>" });
    await until(() => open().length === 2, 10_000, "two email cards");
    expect(open().map((i) => (i.payload as { subject: string }).subject).sort()).toEqual(["Dinner?", "Sale"]);
    expect(signals.store.get("fastmail-mail", "mail:E2")).toMatchObject({ result: "card", status: "done", note: "primary: archive (no history); no filter" });
    expect(signals.store.get("fastmail-mail", "mail:E1")).toMatchObject({ note: "primary: archive (Jev unsure); known correspondent" });
    // Jev routes nothing; it is asked only for the friend's card's primary (the newsletter is automated: Archive, no question).
    expect(asked.map((input) => Object.keys((input as { questions: object }).questions))).toEqual([["primary"]]);
    expect(feedStore.handledSince("bot_main", 0)).toEqual([]);
    // E1's wake for Comms waits for the end of quiet hours; E2 wakes no one.
    expect(signals.store.get("fastmail-mail", "signals-wake:mail:E1")).toMatchObject({ result: "wake", status: "held", owner: "run_comms", note: "known correspondent" });
    expect(signals.store.get("fastmail-mail", "signals-wake:mail:E2")).toBeNull();
    expect(sent).toEqual([]);

    // Quiet hours over: Comms is woken about E1, with its card's key.
    editJson(join(mailDir, "source.json"), (s) => { delete s.quietHours; });
    const card = open().find((i) => (i.payload as { subject: string }).subject === "Dinner?")!;
    await signals.reload();
    signals.store.requeue("fastmail-mail", "signals-wake:mail:E1", "held", Date.now() - 1, ["held"]);
    await signals.releaseDue();
    await until(() => sent.some((m) => m.threadId === "thr_run_comms"), 8000, "Comms woken");
    const wake = sent.filter((m) => m.threadId === "thr_run_comms");
    expect(wake).toHaveLength(1);
    expect(batchOf(wake[0]!.text)).toEqual([expect.objectContaining({ id: "mail:E1", kind: "mail.new", note: "known correspondent", card: card.key })]);
    expect(wake[0]!.text).toMatch(/signals_card_draft/);

    // Comms puts its draft on the card unasked, once; the card shows Send reply, first.
    expect(await signals.attachDraft(card.key, { body: "Friday works." }, async (owner) => owner === "run_comms")).toMatchObject({ ok: true });
    expect(feedStore.get(card.id)).toMatchObject({ closedAs: null, working: null, payload: { draft: { body: "Friday works." } } });
    expect(feedStore.get(card.id)!.actions.slice(0, 2)).toMatchObject([{ id: "send", type: "script", script: "mail" }, { id: "archive" }]);
    expect(await signals.attachDraft(card.key, { body: "Again" }, async () => true)).toMatchObject({ ok: false });
    // No wake, no unasked draft: the newsletter's card takes one only through Draft reply.
    const sale = open().find((i) => (i.payload as { subject: string }).subject === "Sale")!;
    expect(await signals.attachDraft(sale.key, { body: "No thanks" }, async () => true)).toMatchObject({ ok: false });
  }, 60_000);

  it("changes made in Fastmail reach the email cards: read keeps the card, archived, deleted and replied close it with a Handled row, and a lost Email state checks every open card", async () => {
    const fake = mock = await createMock();
    const root = scratchRoot();
    execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--comms", "run_comms", "--home", "run_home", "--user-name", "Alex", "--timezone", "UTC"]);
    const mailDir = join(root, "sources", "fastmail-mail");
    writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${fake.token}\n`, { mode: 0o600 });
    editJson(join(mailDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "api.env"), sessionUrl: fake.sessionUrl, heartbeatSeconds: 1, mailCards: true }));
    editJson(join(mailDir, "source.json"), (s) => { delete s.quietHours; });
    editJson(join(root, "sources", "fastmail-calendar", "source.json"), (s) => { s.enabled = false; });
    fake.addEmail({ id: "S1", mailboxIds: { "mb-sent": true }, from: [{ email: fake.user }], to: [{ name: "Friend", email: "friend@example.test" }] });
    fake.hooks.snooze = true; // the session offers Fastmail's snooze extension

    const { signals, feedStore } = await wire(root);
    await until(() => fake.clientCount() > 0 && existsSync(join(mailDir, "state", "correspondents.json")), 10_000, "mail connected");
    const cardOf = (emailId: string) => feedStore.openOf({ type: "plugin", id: PLUGIN }).concat()
      .find((i) => (i.payload as { mail?: { emailId?: string } }).mail?.emailId === emailId) ?? null;
    const keyOf = (emailId: string) => `signals:fastmail-mail:mail:${emailId}`;
    const item = (emailId: string) => feedStore.byKey("bot_main", { type: "plugin", id: PLUGIN }, keyOf(emailId));
    const handled = () => feedStore.handledSince("bot_main", 0).map((row) => row.text);
    const friend = (id: string, subject: string) => fake.addEmail({ id, from: [{ name: "Friend", email: "friend@example.test" }], subject });

    for (const [id, subject] of [["E1", "Dinner?"], ["E2", "Photos"], ["E3", "Old news"], ["E4", "Plans"]] as const) friend(id, subject);
    await until(() => ["E1", "E2", "E3", "E4"].every((id) => cardOf(id)), 10_000, "four email cards");
    // Signals lists them for the source in cards.json.
    await until(() => (JSON.parse(readFileSync(join(mailDir, "cards.json"), "utf8")) as { cards: unknown[] }).cards.length === 4, 5000, "cards.json");
    // Only ids, state and the card's ref (ids and the subject): no body, no addresses.
    for (const c of (JSON.parse(readFileSync(join(mailDir, "cards.json"), "utf8")) as { cards: Record<string, Record<string, unknown>>[] }).cards) {
      expect(Object.keys(c).sort()).toEqual(["at", "id", "key", "kind", "ref", "state", "unread", "working"]);
      expect(Object.keys(c.ref!).sort()).toEqual(["emailId", "mailboxIds", "subject", "threadId"]);
    }
    expect(readFileSync(join(mailDir, "cards.json"), "utf8")).not.toMatch(/friend@example|Hi there/);
    expect(item("E1")).toMatchObject({ state: "new", unread: true });

    // Read in Fastmail: the card is read and stays open.
    fake.updateEmail("E1", { "keywords/$seen": true });
    await until(() => item("E1")?.unread === false, 8000, "E1 read");
    expect(item("E1")).toMatchObject({ state: "new", closedAs: null });

    // Archived in Fastmail: closed as archived, "in Fastmail", with a Handled row.
    fake.updateEmail("E2", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-archive": true });
    await until(() => item("E2")?.state === "done", 8000, "E2 archived");
    expect(item("E2")).toMatchObject({ closedAs: "archived", outcome: { ok: true, note: "in Fastmail" } });
    expect(handled()).toContain("Archived in Fastmail: Friend: Photos");

    // Moved to Trash: deleted.
    fake.updateEmail("E3", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-trash": true });
    await until(() => item("E3")?.state === "done", 8000, "E3 deleted");
    expect(item("E3")).toMatchObject({ closedAs: "deleted" });
    expect(handled()).toContain("Deleted in Fastmail: Friend: Old news");

    // A reply from Fastmail: the user's message in Sent on the card's thread closes it as replied.
    fake.addEmail({ id: "R4", threadId: "TE4", mailboxIds: { "mb-sent": true }, keywords: { $seen: true }, from: [{ email: fake.user }], to: [{ email: "friend@example.test" }], subject: "Re: Plans" });
    await until(() => item("E4")?.state === "done", 8000, "E4 replied");
    expect(item("E4")).toMatchObject({ closedAs: "replied", outcome: { ok: true, note: "in Fastmail" } });
    expect(handled()).toContain("Replied in Fastmail: Friend: Plans");
    // Filed in another folder: closed as filed, with the folder's name. Snoozed: the card sleeps until the mail wakes.
    const wake = Math.floor(Date.now() / 1000) * 1000 + 4 * 3_600_000;
    friend("E6", "Receipt");
    fake.addEmail({ id: "E7", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Later", snoozed: { until: new Date(wake).toISOString() } });
    await until(() => !!cardOf("E6") && !!cardOf("E7"), 10_000, "E6 and E7 cards");
    await until(() => (JSON.parse(readFileSync(join(mailDir, "cards.json"), "utf8")) as { cards: { id: string }[] }).cards.some((c) => c.id === "mail:E7"), 5000, "E7 listed");
    fake.updateEmail("E6", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-receipts": true });
    fake.updateEmail("E7", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-snoozed": true });
    await until(() => item("E6")?.state === "done" && item("E7")?.state === "snoozed", 8000, "E6 filed, E7 snoozed");
    expect(item("E6")).toMatchObject({ closedAs: "filed", outcome: { ok: true, note: "in Receipts in Fastmail" } });
    expect(item("E7")).toMatchObject({ snoozeUntil: wake });
    // The read card was left alone by all of it.
    expect(item("E1")).toMatchObject({ state: "new", unread: false });
    // Each change is one logged event, dropped by the rules with its update.
    expect(signals.store.recent(50, "fastmail-mail").filter((row) => row.kind === "mail.sync").map((row) => [row.result, row.note]).sort())
      .toEqual([["drop", "archived in Fastmail"], ["drop", "deleted in Fastmail"], ["drop", "filed in Receipts in Fastmail"], ["drop", "read in Fastmail"], ["drop", "replied in Fastmail"], ["drop", "snoozed in Fastmail"]]);

    // The server forgets the saved Email state: the next change can't be calculated, so the source
    // starts from now and checks every open card against Fastmail. E5 was destroyed meanwhile.
    friend("E5", "Tickets");
    await until(() => !!cardOf("E5"), 10_000, "E5 card");
    await until(() => (JSON.parse(readFileSync(join(mailDir, "cards.json"), "utf8")) as { cards: { id: string }[] }).cards.some((c) => c.id === "mail:E5"), 5000, "E5 listed");
    fake.forgetEmailStates();
    fake.destroyEmail("E5");
    await until(() => item("E5")?.state === "done", 8000, "E5 deleted by the resync");
    expect(item("E5")).toMatchObject({ closedAs: "deleted" });
    expect(readFileSync(join(root, "logs", "fastmail-mail.log"), "utf8")).toMatch(/starting from now .*3 open card\(s\) checked/);
    expect(item("E1")).toMatchObject({ state: "new", unread: false });
  }, 60_000);

  it("changes made in Fastmail reach the calendar cards: a moved meeting updates its soon and invite cards, an answer or a cancel closes them, Home hears the move, and an expired sync token checks every open card", async () => {
    const fake = mock = await createMock();
    const root = scratchRoot();
    execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--comms", "run_comms", "--home", "run_home", "--user-name", "Alex", "--timezone", "UTC"]);
    const calDir = join(root, "sources", "fastmail-calendar");
    writeFileSync(join(root, "caldav.env"), `FASTMAIL_USERNAME=${fake.user}\nFASTMAIL_CALDAV_APP_PASSWORD=${fake.password}\n`, { mode: 0o600 });
    editJson(join(calDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "caldav.env"), caldavUrl: fake.base, invites: "card", meetingCards: false }));
    editJson(join(calDir, "source.json"), (s) => { delete s.quietHours; });
    editJson(join(root, "sources", "fastmail-mail", "source.json"), (s) => { s.enabled = false; });

    const { feedStore, sent } = await wire(root);
    await until(() => existsSync(join(calDir, "cursor.json")), 10_000, "calendar cursor");
    const now = Math.floor(Date.now() / 1000) * 1000; // iCalendar times are whole seconds
    const link = "https://meet.google.com/aaa-bbbb-ccc";
    const org = { name: "Org Person", address: "org@example.test" };
    const standup = (start: number, end: number, extra: Record<string, unknown> = {}) => ics({ uid: "standup", summary: "Standup", start, end, created: now, description: link, ...extra });
    const pitch = (start: number, partstat = "NEEDS-ACTION") => ics({ uid: "inv-1", summary: "Pitch review", start, end: start + HOUR, created: now, organizer: org, attendees: [{ name: "User", address: fake.user, partstat }] });
    fake.setEvent("personal", "standup.ics", standup(now + 8 * MIN, now + 23 * MIN));
    fake.setEvent("work", "invite.ics", pitch(now + 3 * HOUR));
    const open = (kind: string) => feedStore.openOf({ type: "plugin", id: PLUGIN }).filter((i) => i.kind === kind);
    await until(() => open("event").length === 1 && open("invite").length === 1, 10_000, "soon and invite cards");
    const soon = open("event")[0]!;
    const invite = open("invite")[0]!;
    expect(soon.anchor).toMatchObject({ at: now + 8 * MIN });
    // cards.json holds the events' ids, times, title and a hash of the place: no attendees, organizer or link.
    await until(() => (JSON.parse(readFileSync(join(calDir, "cards.json"), "utf8")) as { cards: unknown[] }).cards.length === 2, 5000, "cards.json");
    const listed = readFileSync(join(calDir, "cards.json"), "utf8");
    expect(listed).not.toMatch(/org@example\.test|Org Person|meet\.google/);
    for (const c of (JSON.parse(listed) as { cards: { ref: Record<string, unknown> }[] }).cards) {
      expect(Object.keys(c.ref).filter((k) => !["uid", "href", "calendarHref", "recurrenceId", "start", "end", "title", "place"].includes(k))).toEqual([]);
    }

    // The standup moves 3 minutes earlier: its soon card shows the new time, anchor and expiry; no second card.
    fake.setEvent("personal", "standup.ics", standup(now + 5 * MIN, now + 20 * MIN, { sequence: 1 }));
    await until(() => (feedStore.get(soon.id)?.payload as { start?: number }).start === now + 5 * MIN, 8000, "soon card moved");
    expect(feedStore.get(soon.id)).toMatchObject({ state: "new", title: "Standup in 5 min", expiresAt: now + 20 * MIN, anchor: { type: "start", at: now + 5 * MIN, end: now + 20 * MIN } });
    expect(feedStore.get(soon.id)!.primary).toMatchObject({ id: "join", href: link });
    // Home owns its own meeting items: it is woken, with a note saying what to do.
    await until(() => sent.some((m) => m.threadId === "thr_run_home" && /moved in Fastmail: update your Now & next item/.test(m.text)), 8000, "Home told of the move");
    await new Promise((resolve) => setTimeout(resolve, 800)); // a few more runs: still one soon card
    expect(open("event")).toHaveLength(1);

    // The invite moves: its card follows, still waiting for an answer.
    fake.setEvent("work", "invite.ics", pitch(now + 5 * HOUR));
    await until(() => (feedStore.get(invite.id)?.payload as { start?: number }).start === now + 5 * HOUR, 8000, "invite moved");
    expect(feedStore.get(invite.id)).toMatchObject({ state: "new", anchor: { at: now + 5 * HOUR } });

    // Accepted in Fastmail: the invite card closes as accepted.
    fake.setEvent("work", "invite.ics", pitch(now + 5 * HOUR, "ACCEPTED"));
    await until(() => feedStore.get(invite.id)?.state === "done", 8000, "invite answered");
    expect(feedStore.get(invite.id)).toMatchObject({ closedAs: "accepted", outcome: { ok: true, note: "in Fastmail" } });
    expect(feedStore.handledSince("bot_main", 0).map((r) => r.text)).toContain("Accepted in Fastmail: Invite: Pitch review");
    expect(fake.puts).toEqual([]); // nothing was written to the calendar

    // The standup moves to this afternoon (over 2 h away): the soon card closes as moved.
    fake.setEvent("personal", "standup.ics", standup(now + 4 * HOUR, now + 5 * HOUR, { sequence: 2 }));
    await until(() => feedStore.get(soon.id)?.state === "done", 8000, "soon card closed");
    expect(feedStore.get(soon.id)).toMatchObject({ closedAs: "moved" });

    // Deleted in Fastmail: closed as cancelled.
    fake.setEvent("personal", "sync.ics", ics({ uid: "sync", summary: "Sync", start: now + 7 * MIN, end: now + 30 * MIN, created: now, description: link }));
    await until(() => open("event").length === 1, 8000, "sync card");
    const sync = open("event")[0]!;
    // Moved to another calendar (a delete here, the same UID there): the card stays, and follows it.
    fake.deleteEvent("personal", "sync.ics");
    fake.setEvent("work", "sync-moved.ics", ics({ uid: "sync", summary: "Sync", start: now + 7 * MIN, end: now + 30 * MIN, created: now, description: link }));
    await until(() => (JSON.parse(readFileSync(join(calDir, "cards.json"), "utf8")) as { cards: { ref: { href: string } }[] }).cards.some((c) => c.ref.href.endsWith("/work/sync-moved.ics")), 8000, "card follows the move");
    expect(feedStore.get(sync.id)).toMatchObject({ state: "new" });
    expect(sent.some((m) => m.threadId === "thr_run_home" && /cancelled/i.test(m.text) && /Sync/.test(m.text))).toBe(false);
    fake.deleteEvent("work", "sync-moved.ics");
    await until(() => feedStore.get(sync.id)?.state === "done", 8000, "sync cancelled");
    expect(feedStore.get(sync.id)).toMatchObject({ closedAs: "cancelled", outcome: { note: "in Fastmail" } });
    expect(feedStore.handledSince("bot_main", 0).map((r) => r.text)).toContain("Cancelled in Fastmail: Sync in 7 min");

    // The sync token expires while a meeting is cancelled: the source starts from now and checks
    // every open card of that calendar, which closes the cancelled one.
    fake.setEvent("personal", "retro.ics", ics({ uid: "retro", summary: "Retro", start: now + 9 * MIN, end: now + 40 * MIN, created: now, description: link }));
    await until(() => open("event").length === 1, 8000, "retro card");
    const retro = open("event")[0]!;
    await until(() => (JSON.parse(readFileSync(join(calDir, "cards.json"), "utf8")) as { cards: { id: string }[] }).cards.some((c) => c.id === retro.key.split(":").slice(2).join(":")), 5000, "retro listed");
    fake.setEvent("personal", "retro.ics", ics({ uid: "retro", summary: "Retro", start: now + 9 * MIN, end: now + 40 * MIN, created: now, description: link, status: "CANCELLED" }));
    fake.expireSync("personal");
    await until(() => feedStore.get(retro.id)?.state === "done", 8000, "retro cancelled by the resync");
    expect(feedStore.get(retro.id)).toMatchObject({ closedAs: "cancelled" });
    expect(readFileSync(join(root, "logs", "fastmail-calendar.log"), "utf8")).toMatch(/sync token expired; starting from now .*1 open card\(s\) checked/);
  }, 60_000);

  it("meeting cards: a meeting appears in Now & next, moves in place, is raised with Join first in its last minutes (no second card), and closes when cancelled; Home isn't woken", async () => {
    const fake = mock = await createMock();
    const root = scratchRoot();
    execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--comms", "run_comms", "--home", "run_home", "--user-name", "Alex", "--timezone", "UTC"]);
    const calDir = join(root, "sources", "fastmail-calendar");
    writeFileSync(join(root, "caldav.env"), `FASTMAIL_USERNAME=${fake.user}\nFASTMAIL_CALDAV_APP_PASSWORD=${fake.password}\n`, { mode: 0o600 });
    // The defaults: meeting cards on, invite cards.
    editJson(join(calDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "caldav.env"), caldavUrl: fake.base }));
    editJson(join(calDir, "source.json"), (s) => { delete s.quietHours; });
    editJson(join(root, "sources", "fastmail-mail", "source.json"), (s) => { s.enabled = false; });
    const source = JSON.parse(readFileSync(join(calDir, "source.json"), "utf8")) as { cardCap: number; maxEventsPerMinute: number };
    expect([source.cardCap, source.maxEventsPerMinute]).toEqual([200, 120]);

    const now = Math.floor(Date.now() / 1000) * 1000;
    const link = "https://meet.google.com/aaa-bbbb-ccc";
    const review = (start: number, extra: Record<string, unknown> = {}) => ics({ uid: "review", summary: "Design review", start, end: start + HOUR, created: now, location: "Room 4", description: link,
      attendees: [{ name: "Sam", address: "sam@example.test", partstat: "ACCEPTED" }], ...extra });
    // There before Signals starts: the first run puts it on Home (no change needed).
    fake.setEvent("work", "review.ics", review(now + 2 * HOUR));
    const { feed, feedStore, sent, signals } = await wire(root);
    const events = () => feedStore.openOf({ type: "plugin", id: PLUGIN }).filter((i) => i.kind === "event");
    await until(() => events().length === 1, 10_000, "meeting card");
    const card = events()[0]!;
    expect(card).toMatchObject({
      title: "Design review", priority: "normal", expiresAt: now + 3 * HOUR,
      anchor: { type: "start", at: now + 2 * HOUR, end: now + 3 * HOUR },
      payload: { title: "Design review", start: now + 2 * HOUR, end: now + 3 * HOUR, location: "Room 4", attendees: [{ name: "Sam", response: "accepted" }], calendar: "Work" },
    });
    expect(card.actions.slice(0, 2)).toMatchObject([{ id: "calendar", label: "Open in Fastmail", type: "link" }, { id: "join", label: "Join", type: "link", href: link }]);
    expect(card.actions.map((a) => a.id)).toEqual(["calendar", "join", "snooze", "wont_do"]);

    // Moved an hour later in Fastmail: the same card, at the new time.
    fake.setEvent("work", "review.ics", review(now + 3 * HOUR, { sequence: 1 }));
    await until(() => (feedStore.get(card.id)?.payload as { start?: number }).start === now + 3 * HOUR, 8000, "card moved");
    expect(feedStore.get(card.id)).toMatchObject({ state: "new", anchor: { at: now + 3 * HOUR, end: now + 4 * HOUR }, expiresAt: now + 4 * HOUR });

    // Moved to 6 minutes from now: the same card is raised, Join first. No separate "starts soon" card.
    fake.setEvent("work", "review.ics", review(now + 6 * MIN, { sequence: 2 }));
    await until(() => feedStore.get(card.id)?.priority === "high", 8000, "card raised");
    expect(feedStore.get(card.id)!.actions[0]).toMatchObject({ id: "join", type: "link", href: link, outcome: "done" });
    expect(feedStore.get(card.id)!.anchor).toMatchObject({ at: now + 6 * MIN });
    await new Promise((resolve) => setTimeout(resolve, 900)); // a few more runs
    expect(events().map((i) => i.id)).toEqual([card.id]);

    // Cancelled in Fastmail: the card closes as cancelled, with a Handled row.
    fake.setEvent("work", "review.ics", review(now + 6 * MIN, { sequence: 3, status: "CANCELLED" }));
    await until(() => feedStore.get(card.id)?.state === "done", 8000, "card closed");
    expect(feedStore.get(card.id)).toMatchObject({ closedAs: "cancelled", outcome: { ok: true, note: "in Fastmail" } });
    expect(feedStore.handledSince("bot_main", 0).map((r) => r.text)).toContain("Cancelled in Fastmail: Design review");
    // The user marks a meeting Won't go: cards.json lists it as closed, and a move later the same
    // day doesn't bring it back.
    const coffee = (start: number, sequence = 0) => ics({ uid: "coffee", summary: "Coffee", start, end: start + 30 * MIN, created: now, sequence });
    fake.setEvent("personal", "coffee.ics", coffee(now + 2 * HOUR));
    await until(() => events().some((i) => i.title === "Coffee"), 8000, "coffee card");
    const cup = events().find((i) => i.title === "Coffee")!;
    await feed.act(cup.id, "wont_do", {}, { reason: "Busy" });
    type Listed = { cards: { id: string }[]; closed: { id: string; how: string; outcome: string | null; ref: { uid: string } }[] };
    await until(() => (JSON.parse(readFileSync(join(calDir, "cards.json"), "utf8")) as Listed).closed.some((c) => c.ref.uid === "coffee"), 8000, "listed as closed");
    expect((JSON.parse(readFileSync(join(calDir, "cards.json"), "utf8")) as Listed).closed.find((c) => c.ref.uid === "coffee")).toMatchObject({ how: "wont_do", outcome: "wont_do" });
    fake.setEvent("personal", "coffee.ics", coffee(now + 3 * HOUR, 1));
    await new Promise((resolve) => setTimeout(resolve, 1200)); // a few runs
    expect(events().filter((i) => i.title === "Coffee")).toEqual([]);

    // Home was never woken about it: the card showed every change.
    expect(sent.filter((m) => m.threadId === "thr_run_home")).toEqual([]);
    expect(signals.overview(50).events.filter((e) => e.source === "fastmail-calendar" && e.status === "failed")).toEqual([]);
    expect(fake.puts).toEqual([]);
  }, 60_000);
});
