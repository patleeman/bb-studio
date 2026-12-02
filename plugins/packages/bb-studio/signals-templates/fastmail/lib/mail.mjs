// Fastmail mail: turning JMAP Email objects into Signals events, and the Email/changes sync.
import { clip, lower } from "./util.mjs";

// Header forms follow RFC 8621 §4.1.2: List-Unsubscribe may only be fetched Raw or asURLs (asText is
// rejected with invalidArguments), so it is fetched Raw; we only need to know it's there.
export const LIST_UNSUBSCRIBE = "header:List-Unsubscribe";
export const EMAIL_PROPERTIES = [
  "id", "threadId", "mailboxIds", "keywords", "from", "sender", "to", "cc", "replyTo", "subject",
  "preview", "receivedAt", "messageId", "inReplyTo", "references", "hasAttachment",
  "header:List-Id:asText", LIST_UNSUBSCRIBE, "header:Auto-Submitted:asText",
  "header:Precedence:asText", "header:X-Auto-Response-Suppress:asText",
];

/** The body parts and their text, for an event's `data.text` (the card's message). */
export const BODY_PROPERTIES = ["textBody", "bodyValues"];
export const BODY_FETCH = { fetchTextBodyValues: true, maxBodyValueBytes: 16_000 };
/** How much of a message's text an event carries (its data is at most 16 KB of JSON). */
export const TEXT_MAX = 3000;

/** A message's text: its text/plain body, or its HTML body as rough text; newlines kept. */
export function plainText(email) {
  const values = email.bodyValues ?? {};
  const parts = (email.textBody ?? []).map((p) => ({ type: p.type, value: values[p.partId]?.value ?? "" }));
  return parts.map((p) => (p.type === "text/html"
    ? p.value.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    : p.value)).join("\n").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Mailbox roles whose new mail is never an event (sent mail only feeds the correspondents cache). */
const SKIP_ROLES = new Set(["drafts", "sent", "junk", "trash"]);

const first = (list) => (Array.isArray(list) && list.length ? list[0] : null);
const addr = (p) => lower(p?.email);

/** Fills a link template such as https://app.fastmail.com/mail/Inbox/{threadId}.{emailId}. */
export const fillLink = (template, email) =>
  template.replace("{threadId}", encodeURIComponent(email.threadId)).replace("{emailId}", encodeURIComponent(email.id));

/**
 * One JMAP Email as a mail.new event, or null when it shouldn't be one (a draft, sent mail,
 * junk or trash). `ctx`: {roles: Map<mailboxId, role>, me: Set<address>, repliesToMe: Set<threadId>, link}.
 */
export function toMailEvent(email, ctx) {
  if (email.keywords?.$draft) return null;
  const roles = Object.keys(email.mailboxIds ?? {}).map((id) => ctx.roles.get(id) ?? null);
  if (roles.length && roles.every((role) => role && SKIP_ROLES.has(role))) return null;
  const from = first(email.from) ?? first(email.sender);
  const fromName = clip(from?.name || from?.email || "Unknown sender", 200);
  const subject = clip(email.subject || "(no subject)", 300);
  const preview = clip(email.preview, 400);
  const full = plainText(email);
  const text = full.length > TEXT_MAX ? `${full.slice(0, TEXT_MAX - 1)}…` : full;
  const at = Date.parse(email.receivedAt) || Date.now();
  return {
    kind: "mail.new",
    id: `mail:${email.id}`,
    at,
    from: from ? { name: fromName, ...(from.email ? { address: clip(from.email, 320) } : {}) } : { name: fromName },
    summary: clip(`${fromName}: ${subject}${preview ? ` — ${preview}` : ""}`, 1000),
    link: ctx.link ? fillLink(ctx.link, email) : undefined,
    data: {
      emailId: email.id,
      threadId: email.threadId,
      messageId: clip(first(email.messageId), 300) || null,
      inReplyTo: clip(first(email.inReplyTo), 300) || null,
      subject,
      preview,
      text,
      to: (email.to ?? []).slice(0, 20).map((p) => clip(p.email, 320)).filter(Boolean),
      cc: (email.cc ?? []).slice(0, 20).map((p) => clip(p.email, 320)).filter(Boolean),
      // Where a reply goes when it isn't the sender (Send reply uses Reply-To, else From).
      replyTo: (email.replyTo ?? []).slice(0, 20).map((p) => clip(p.email, 320)).filter(Boolean),
      mailboxRoles: roles.filter(Boolean),
      listId: clip(email["header:List-Id:asText"], 300) || null,
      listUnsubscribe: Boolean(email[LIST_UNSUBSCRIBE]?.trim()),
      autoSubmitted: clip(email["header:Auto-Submitted:asText"], 60) || null,
      precedence: clip(email["header:Precedence:asText"], 60) || null,
      autoResponseSuppress: Boolean(email["header:X-Auto-Response-Suppress:asText"]),
      hasAttachment: Boolean(email.hasAttachment),
      isFromMe: ctx.me.has(addr(from)),
      repliesToMyThread: ctx.repliesToMe.has(email.threadId),
    },
  };
}

/** The recipients and sender addresses of sent mail, for the correspondents cache. */
export function sentAddresses(emails) {
  const to = new Set();
  const me = new Set();
  for (const email of emails) {
    for (const p of [...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])]) if (p.email) to.add(lower(p.email));
    for (const p of email.from ?? []) if (p.email) me.add(lower(p.email));
  }
  return { to, me };
}

export const RECENT_MAX = 200;

// Changes made in Fastmail to the mail behind open email cards ------------------------------------

/** What a change in Fastmail does to an email card, strongest first (one change per card). */
export const MAIL_CHANGES = ["deleted", "replied", "archived", "read"];
const CHANGE_WORDS = { deleted: "Deleted", replied: "Replied", archived: "Archived", read: "Read" };

/**
 * This source's open email cards (from readCards): [{id, emailId, threadId, unread, at, subject,
 * inInbox, inArchive}]. Cards with an action running are left out: the action settles them.
 */
export function mailCards(cards) {
  return cards
    .filter((c) => c.kind === "mail.new" && typeof c.data?.emailId === "string" && !c.working)
    .map((c) => ({
      id: c.id, emailId: c.data.emailId, threadId: typeof c.data.threadId === "string" ? c.data.threadId : null,
      unread: c.unread !== false, at: typeof c.at === "number" ? c.at : 0, subject: clip(c.data.subject || "(no subject)", 300),
      inInbox: (c.data.mailboxRoles ?? []).includes("inbox"), inArchive: (c.data.mailboxRoles ?? []).includes("archive"),
    }));
}

/**
 * A mail.sync event: the mail behind an open card changed in Fastmail. The rules turn it into an
 * update of that card. `stamp` (the Email state) makes a later read after an unread a new event.
 */
export function mailSyncEvent(card, change, { now = Date.now(), stamp = null } = {}) {
  return {
    kind: "mail.sync",
    id: clip(`mailsync:${card.id}:${change}${change === "read" && stamp ? `:${stamp}` : ""}`, 200),
    at: now,
    summary: clip(`${CHANGE_WORDS[change]} in Fastmail: ${card.subject}`, 1000),
    data: { card: card.id, change, emailId: card.emailId, threadId: card.threadId },
  };
}

/**
 * The people the user sent mail to, newest first, one entry each ({address, name, at, forward}:
 * forward when it went out as a forward), from `emails` (sent mail) ahead of `older`. The rules
 * offer them as Forward's recipients.
 */
export function recentRecipients(emails, me, older = []) {
  const seen = new Set();
  const out = [];
  const sorted = [...emails].sort((a, b) => Date.parse(b.receivedAt ?? 0) - Date.parse(a.receivedAt ?? 0));
  const fresh = sorted.flatMap((e) => [...(e.to ?? []), ...(e.cc ?? [])].map((p) => ({
    address: lower(p.email), name: clip(p.name, 200), at: Date.parse(e.receivedAt ?? 0) || 0, forward: /^\s*fwd?:/i.test(e.subject ?? ""),
  })));
  for (const entry of [...fresh, ...older]) {
    if (!entry.address || me.has(entry.address) || seen.has(entry.address)) continue;
    seen.add(entry.address);
    out.push(entry);
    if (out.length >= RECENT_MAX) break;
  }
  return out;
}

/**
 * The mail side of the source: tracks the Email state (the cursor) and turns changes into events.
 * `jmap` is a connected Jmap; `cache` is the correspondents state file.
 */
export class MailSync {
  constructor({ jmap, cache, settings, log }) {
    this.jmap = jmap;
    this.cache = cache;
    this.settings = settings;
    this.log = log;
    this.roles = null;
  }

  async loadMailboxes() {
    const { list } = await this.jmap.one("Mailbox/get", { properties: ["id", "role", "name"] });
    this.roles = new Map(list.map((m) => [m.id, m.role ?? null]));
    this.sentId = list.find((m) => m.role === "sent")?.id ?? null;
  }

  me() {
    const c = this.cache.read({});
    return new Set([...(c.me ?? []), lower(this.jmap.username), ...(this.settings.myAddresses ?? []).map(lower)].filter(Boolean));
  }

  /** Refreshes the correspondents cache from Sent when it's older than a day (or `force`). */
  async refreshCorrespondents(force = false) {
    const c = this.cache.read({});
    const ageMs = Date.now() - (c.refreshedAt ?? 0);
    if (!force && ageMs < 24 * 3600_000) return false;
    if (!this.roles) await this.loadMailboxes();
    if (!this.sentId) return false;
    const limit = this.settings.correspondentsFromSent ?? 2000;
    const { ids } = await this.jmap.one("Email/query", {
      filter: { inMailbox: this.sentId }, sort: [{ property: "receivedAt", isAscending: false }], limit,
    });
    const emails = await this.jmap.getAll("Email", ids, ["from", "to", "cc", "bcc", "subject", "receivedAt"]);
    const { to, me } = sentAddresses(emails);
    for (const own of me) to.delete(own);
    this.cache.write({ refreshedAt: Date.now(), me: [...me], addresses: [...to].slice(0, 20_000), recent: recentRecipients(emails, me) });
    this.log(`correspondents refreshed: ${to.size} addresses from ${emails.length} sent messages`);
    return true;
  }

  /** Adds the recipients of newly sent mail to the cache, so a reply from them counts as known. */
  rememberSent(emails) {
    if (!emails.length) return;
    const c = this.cache.read({});
    const { to, me } = sentAddresses(emails);
    const known = new Set(c.addresses ?? []);
    const own = new Set([...(c.me ?? []), ...me]);
    for (const a of to) if (!own.has(a)) known.add(a);
    this.cache.write({ ...c, me: [...own], addresses: [...known], recent: recentRecipients(emails, own, c.recent ?? []) });
  }

  /**
   * What happened in Fastmail to the mail behind open cards (mailCards): [{card, change}], one change
   * per card (MAIL_CHANGES). `touched`: the Email ids created or updated since the last look (null:
   * check everything, for a resync); `destroyed`: the ids destroyed. Reads only.
   * - deleted: the message is gone, or in Trash;
   * - archived: it left the Inbox (or reached Archive);
   * - replied: a message from the user, in Sent and not a draft, on the card's thread, at or after the card's;
   * - read: $seen while the card is unread.
   */
  async checkCards(cards, { touched = null, destroyed = new Set() } = {}) {
    if (!cards.length) return [];
    if (!this.roles) await this.loadMailboxes();
    const found = new Map();
    const set = (card, change) => {
      const prev = found.get(card.id);
      if (!prev || MAIL_CHANGES.indexOf(change) < MAIL_CHANGES.indexOf(prev)) found.set(card.id, change);
    };
    const own = cards.filter((c) => touched === null || touched.has(c.emailId) || destroyed.has(c.emailId));
    for (const c of own) if (destroyed.has(c.emailId)) set(c, "deleted");
    const ids = [...new Set(own.filter((c) => !destroyed.has(c.emailId)).map((c) => c.emailId))];
    if (ids.length) {
      const byId = new Map((await this.jmap.getAll("Email", ids, ["id", "mailboxIds", "keywords"])).map((e) => [e.id, e]));
      for (const c of own) {
        if (destroyed.has(c.emailId)) continue;
        const e = byId.get(c.emailId);
        if (!e) { set(c, "deleted"); continue; }
        const roles = new Set(Object.keys(e.mailboxIds ?? {}).map((id) => this.roles.get(id) ?? null));
        if (roles.has("trash")) set(c, "deleted");
        else if ((c.inInbox && !roles.has("inbox")) || (!c.inArchive && roles.has("archive") && !roles.has("inbox"))) set(c, "archived");
        else if (e.keywords?.$seen && c.unread) set(c, "read");
      }
    }
    // Replies the user sent from Fastmail, on the open cards' threads.
    const open = cards.filter((c) => c.threadId && found.get(c.id) !== "deleted");
    const threadIds = [...new Set(open.map((c) => c.threadId))];
    if (threadIds.length && (touched === null || touched.size) && this.sentId) {
      const cardIds = new Set(cards.map((c) => c.emailId));
      const candidates = [];
      for (const t of await this.jmap.getAll("Thread", threadIds)) {
        for (const id of (t.emailIds ?? []).slice(-50)) if (!cardIds.has(id) && (touched === null || touched.has(id))) candidates.push(id);
      }
      if (candidates.length) {
        const me = this.me();
        const emails = await this.jmap.getAll("Email", candidates, ["id", "threadId", "mailboxIds", "keywords", "from", "receivedAt"]);
        for (const e of emails) {
          if (e.keywords?.$draft || !e.mailboxIds?.[this.sentId] || !(e.from ?? []).some((p) => me.has(lower(p.email)))) continue;
          const at = Date.parse(e.receivedAt) || 0;
          for (const c of open) if (c.threadId === e.threadId && at >= c.at) set(c, "replied");
        }
      }
    }
    return cards.filter((c) => found.has(c.id)).map((card) => ({ card, change: found.get(card.id) }));
  }

  /** mail.sync events for every open card checked against Fastmail now (after a lost Email state). */
  async resyncEvents(cards, stamp) {
    const changes = await this.checkCards(cards, { touched: null });
    return changes.map(({ card, change }) => mailSyncEvent(card, change, { stamp }));
  }

  /** The current Email state, for a first run (no events for mail that already exists). */
  async currentState() {
    const { state } = await this.jmap.one("Email/get", { ids: [] });
    return state;
  }

  /** Threads (of the given ids) holding an earlier message from the user. */
  async threadsWithMe(threadIds, newIds, me) {
    if (!threadIds.length) return new Set();
    const threads = await this.jmap.getAll("Thread", threadIds);
    const others = new Map();
    for (const t of threads) for (const id of t.emailIds.slice(-50)) if (!newIds.has(id)) others.set(id, t.id);
    if (!others.size) return new Set();
    const list = await this.jmap.getAll("Email", [...others.keys()], ["id", "from", "mailboxIds"]);
    const out = new Set();
    for (const e of list) {
      const fromMe = (e.from ?? []).some((p) => me.has(lower(p.email)));
      const inSent = this.sentId && e.mailboxIds?.[this.sentId];
      if (fromMe || inSent) out.add(others.get(e.id));
    }
    return out;
  }

  /**
   * Events for everything created since `state`, and mail.sync events for open cards (`cards`, from
   * mailCards) whose mail was updated or destroyed: read, archived, deleted, or replied to from
   * Fastmail. Returns {events, state, more}; `more`: there are changes past this pass's 20 pages
   * (the caller runs again). When the server can't calculate changes from an old state, it starts
   * over from now (and says so in `reset`), and checks every open card against Fastmail instead.
   */
  async changes(state, cards = []) {
    if (!this.roles) await this.loadMailboxes();
    const created = [];
    const updated = [];
    const destroyed = [];
    let since = state;
    let more = false;
    for (let page = 0; page < 20; page++) {
      let res;
      try {
        res = await this.jmap.one("Email/changes", { sinceState: since, maxChanges: 200 });
      } catch (err) {
        if (err.type !== "cannotCalculateChanges") throw err;
        // The state from before the check: anything that changes meanwhile comes in the next changes.
        const now = await this.currentState();
        return { events: await this.resyncEvents(cards, now), state: now, reset: true, checked: cards.length };
      }
      created.push(...res.created);
      updated.push(...(res.updated ?? []));
      destroyed.push(...(res.destroyed ?? []));
      since = res.newState;
      more = res.hasMoreChanges;
      if (!more) break;
    }
    const touched = new Set([...created, ...updated]);
    const synced = cards.length && (touched.size || destroyed.length)
      ? (await this.checkCards(cards, { touched, destroyed: new Set(destroyed) })).map(({ card, change }) => mailSyncEvent(card, change, { stamp: since }))
      : [];
    if (!created.length) return { events: synced, state: since, more };
    const emails = await this.jmap.getAll("Email", created, [...EMAIL_PROPERTIES, ...BODY_PROPERTIES], 100, BODY_FETCH);
    const sent = emails.filter((e) => this.sentId && e.mailboxIds?.[this.sentId]);
    this.rememberSent(sent);
    const me = this.me();
    const incoming = emails.filter((e) => !sent.includes(e));
    const newIds = new Set(created);
    const repliesToMe = await this.threadsWithMe([...new Set(incoming.map((e) => e.threadId))], newIds, me);
    const ctx = { roles: this.roles, me, repliesToMe, link: this.settings.mailLink };
    const events = incoming
      .map((e) => toMailEvent(e, ctx))
      .filter(Boolean)
      .sort((a, b) => a.at - b.at);
    return { events: [...events, ...synced], state: since, more };
  }
}
