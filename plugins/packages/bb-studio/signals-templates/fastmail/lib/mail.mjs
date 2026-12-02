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
   * Events for everything created since `state`. Returns {events, state, more}; `more`: there are
   * changes past this pass's 20 pages (the caller runs again). When the server can't
   * calculate changes from an old state, it starts over from now (and says so in `reset`).
   */
  async changes(state) {
    if (!this.roles) await this.loadMailboxes();
    const created = [];
    let since = state;
    let more = false;
    for (let page = 0; page < 20; page++) {
      let res;
      try {
        res = await this.jmap.one("Email/changes", { sinceState: since, maxChanges: 200 });
      } catch (err) {
        if (err.type === "cannotCalculateChanges") return { events: [], state: await this.currentState(), reset: true };
        throw err;
      }
      created.push(...res.created);
      since = res.newState;
      more = res.hasMoreChanges;
      if (!more) break;
    }
    if (!created.length) return { events: [], state: since, more };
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
    return { events, state: since, more };
  }
}
