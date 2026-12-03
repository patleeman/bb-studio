// A fake Fastmail for tests: a JMAP session, API and EventSource for mail, and a CalDAV server
// for calendars. Only what the Fastmail Signals scripts use. No real data.
import { createServer } from "node:http";
import { parseEvents } from "../lib/ical.mjs";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A server that should never be asked anything: it counts the requests that reach it. */
export async function createEvil() {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, auth: Boolean(req.headers.authorization) });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) };
}

// Strict like Fastmail: Email/get accepts only RFC 8621 Email properties, and header:<Name>:<form>
// only in the forms §4.1.2 allows for that header (Fastmail answers invalidArguments otherwise,
// e.g. for header:List-Unsubscribe:asText). /get calls over maxObjectsInGet are requestTooLarge.
const EMAIL_PROPS = new Set([
  "id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt", "messageId", "inReplyTo",
  "references", "sender", "from", "to", "cc", "bcc", "replyTo", "subject", "sentAt", "hasAttachment",
  "preview", "bodyStructure", "bodyValues", "textBody", "htmlBody", "attachments", "headers",
]);
const ADDRESS_HEADERS = ["from", "sender", "reply-to", "to", "cc", "bcc", "resent-from", "resent-sender", "resent-reply-to", "resent-to", "resent-cc", "resent-bcc"];
const FORMS_FOR = new Map([
  ...["subject", "comments", "keywords", "list-id"].map((h) => [h, ["raw", "text"]]),
  ...ADDRESS_HEADERS.map((h) => [h, ["raw", "addresses", "groupedaddresses"]]),
  ...["message-id", "in-reply-to", "references", "resent-message-id"].map((h) => [h, ["raw", "messageids"]]),
  ...["date", "resent-date"].map((h) => [h, ["raw", "date"]]),
  ...["list-help", "list-unsubscribe", "list-subscribe", "list-post", "list-owner", "list-archive"].map((h) => [h, ["raw", "urls"]]),
]);
const FORMS = ["raw", "text", "addresses", "groupedaddresses", "messageids", "date", "urls"];

/** True when `prop` is an Email property Fastmail accepts in Email/get. */
export function validEmailProperty(prop) {
  if (EMAIL_PROPS.has(prop)) return true;
  const m = /^header:([!-9;-~]+?)(?::as([A-Za-z]+))?(:all)?$/.exec(prop);
  if (!m) return false;
  const form = (m[2] ?? "raw").toLowerCase();
  if (m[2] && form === "raw") return false; // Raw is the default, written without a suffix
  if (!FORMS.includes(form)) return false;
  const allowed = FORMS_FOR.get(m[1].toLowerCase());
  return !allowed || allowed.includes(form);
}

const KEYWORD = /^[!-~]{1,255}$/;
const CREATE_PROPS = new Set(["mailboxIds", "keywords", "from", "to", "cc", "bcc", "replyTo", "sender", "subject", "sentAt", "messageId", "inReplyTo", "references", "receivedAt", "bodyValues", "textBody", "htmlBody", "attachments", "bodyStructure", "headers"]);
const SUBMISSION_CAP = "urn:ietf:params:jmap:submission";
const CONTACTS_CAP = "urn:ietf:params:jmap:contacts";
const SNOOZE_CAP = "urn:ietf:params:jmap:mail:snooze";
// ContactCard (RFC 9610) as far as the lookup uses it: the filter conditions below, OR and AND, and
// /get of these JSContact properties.
const CARD_FILTERS = new Set(["name", "email", "text"]);
const CARD_PROPS = new Set(["id", "uid", "kind", "name", "emails", "nickNames", "organizations", "addressBookIds"]);

/**
 * `token` is read-only (the mail source's: isReadOnly, no submission); `writeToken` may write and
 * send (the actions token). Writes with the read-only one are accountReadOnly, as on Fastmail.
 */
export async function createMock({ token = "test-token", writeToken = "test-write-token", user = "user@example.test", password = "test-app-password", maxObjectsInGet = 4096 } = {}) {
  const accountId = "A1";
  const mailboxes = [
    { id: "mb-inbox", role: "inbox", name: "Inbox" },
    { id: "mb-sent", role: "sent", name: "Sent" },
    { id: "mb-drafts", role: "drafts", name: "Drafts" },
    { id: "mb-junk", role: "junk", name: "Junk" },
    { id: "mb-archive", role: "archive", name: "Archive" },
    { id: "mb-trash", role: "trash", name: "Trash" },
    // Fastmail's Snoozed mailbox has no IANA role; a folder of the user's own.
    { id: "mb-snoozed", role: null, name: "Snoozed" },
    { id: "mb-receipts", role: null, name: "Receipts" },
  ];
  const identities = [{ id: "I1", name: "Test User", email: user, mayDelete: false }];
  // What the server sent, and every write it took, for the tests to check.
  const sent = [];
  const writes = [];
  const emails = new Map();
  const emailLog = []; // [stateNumber, id, "created" | "updated" | "destroyed"]
  let emailState = 100;
  const clients = new Set();
  const calendars = new Map([
    ["personal", { name: "Personal", token: 1, objects: new Map(), log: [] }],
    ["work", { name: "Work", token: 1, objects: new Map(), log: [] }],
  ]);
  const puts = [];
  const stats = { sessions: 0, api: 0, eventSource: 0, propfind: 0, reports: 0, emailGets: [], contactQueries: [] };
  let failAuth = false;
  // Test hooks: a hostile session, hostile hrefs in sync replies, PUTs answered 412.
  // Mail hooks: refuse the next N submissions; hold API answers for delayMs (only requests with
  // delayMethod in them, when it's set). Contacts hooks: no contacts capability for any token
  // (noContacts); a ContactCard/query that takes only the free-text filter (textFilterOnly).
  // Sync hooks: Email/changes from a state below changesFloor is cannotCalculateChanges (the server
  // forgot it); a calendar's sync token below its minToken is invalid (expireSync).
  // snooze: the session offers the JMAP snooze extension, and Email/get gives `snoozed` with it.
  const hooks = { session: {}, syncHrefs: [], conflictPuts: 0, failSubmissions: 0, delayMs: 0, delayMethod: null, noContacts: false, textFilterOnly: false, changesFloor: 50, snooze: false };
  const contacts = [];
  const contactsFor = (who) => who.write && !hooks.noContacts;
  let etagN = 1;

  const home = `/dav/calendars/user/${user}/`;

  function bearer(req) {
    if (failAuth) return null;
    if (req.headers.authorization === `Bearer ${token}`) return { write: false };
    if (writeToken && req.headers.authorization === `Bearer ${writeToken}`) return { write: true };
    return null;
  }
  function basicOk(req) {
    return !failAuth && req.headers.authorization === `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  }
  function pushState() {
    const data = JSON.stringify({ "@type": "StateChange", changed: { [accountId]: { Email: String(emailState) } } });
    for (const res of clients) res.write(`event: state\ndata: ${data}\n\n`);
  }

  function addStored(email) {
    emails.set(email.id, email);
    emailState++;
    emailLog.push([emailState, email.id, "created"]);
  }
  function logChange(id, type) {
    emailState++;
    emailLog.push([emailState, id, type]);
  }

  /** Applies an Email/set patch ("mailboxIds/x": true|null, "keywords/$seen": true|null); a SetError or null. */
  function patchEmail(email, patch) {
    const next = { mailboxIds: { ...email.mailboxIds }, keywords: { ...email.keywords } };
    for (const [path, value] of Object.entries(patch ?? {})) {
      const m = /^(mailboxIds|keywords)\/(.+)$/.exec(path);
      if (!m || (value !== true && value !== null)) return { type: "invalidProperties", properties: [path] };
      if (m[1] === "mailboxIds" && !mailboxes.some((b) => b.id === m[2])) return { type: "invalidProperties", properties: [path], description: "no such mailbox" };
      if (m[1] === "keywords" && !KEYWORD.test(m[2])) return { type: "invalidProperties", properties: [path] };
      if (value) next[m[1]][m[2]] = true;
      else delete next[m[1]][m[2]];
    }
    if (!Object.keys(next.mailboxIds).length) return { type: "invalidProperties", properties: ["mailboxIds"], description: "a message must be in a mailbox" };
    email.mailboxIds = next.mailboxIds;
    email.keywords = next.keywords;
    return null;
  }

  /** Checks an Email/set create the way Fastmail does; returns [email] or [null, SetError]. */
  function createEmail(spec) {
    const bad = Object.keys(spec).filter((k) => !CREATE_PROPS.has(k));
    if (bad.length) return [null, { type: "invalidProperties", properties: bad }];
    const boxes = Object.keys(spec.mailboxIds ?? {});
    if (!boxes.length || boxes.some((id) => !mailboxes.some((b) => b.id === id))) return [null, { type: "invalidProperties", properties: ["mailboxIds"] }];
    if (!Array.isArray(spec.from) || !spec.from.every((p) => typeof p.email === "string")) return [null, { type: "invalidProperties", properties: ["from"] }];
    for (const key of ["messageId", "inReplyTo", "references"]) {
      if (spec[key] != null && (!Array.isArray(spec[key]) || spec[key].some((v) => typeof v !== "string" || /[<>\s]/.test(v)))) return [null, { type: "invalidProperties", properties: [key] }];
    }
    const known = new Set([...emails.values()].flatMap((e) => (e.attachments ?? []).map((a) => a.blobId)));
    if (spec.attachments != null && (!Array.isArray(spec.attachments) || spec.attachments.some((a) => !known.has(a.blobId) || typeof a.type !== "string"))) {
      return [null, { type: "invalidProperties", properties: ["attachments"], description: "unknown blob" }];
    }
    const parts = spec.textBody ?? [];
    if (!parts.length || parts.some((p) => p.type !== "text/plain" || typeof spec.bodyValues?.[p.partId]?.value !== "string")) return [null, { type: "invalidProperties", properties: ["textBody"] }];
    const id = `M${emailState + 1}`;
    const parent = spec.inReplyTo?.length ? [...emails.values()].find((e) => e.messageId?.some((m) => spec.inReplyTo.includes(m))) : null;
    const email = {
      id, threadId: parent?.threadId ?? `T${id}`, mailboxIds: { ...spec.mailboxIds }, keywords: { ...(spec.keywords ?? {}) },
      from: spec.from, sender: null, to: spec.to ?? [], cc: spec.cc ?? [], bcc: [], replyTo: null, subject: spec.subject ?? "",
      preview: parts.map((p) => spec.bodyValues[p.partId].value).join("\n").slice(0, 256), receivedAt: new Date().toISOString(),
      messageId: spec.messageId ?? [`${id}@server.example.test`], inReplyTo: spec.inReplyTo ?? null, references: spec.references ?? null,
      hasAttachment: Boolean(spec.attachments?.length), attachments: spec.attachments ?? [], body: parts.map((p) => spec.bodyValues[p.partId].value).join("\n"),
      "header:List-Id:asText": null, "header:List-Unsubscribe": null, "header:Auto-Submitted:asText": null,
      "header:Precedence:asText": null, "header:X-Auto-Response-Suppress:asText": null,
    };
    addStored(email);
    return [email, null];
  }

  /** A JSContact card against a ContactCard FilterCondition or FilterOperator (substring, any case). */
  function cardMatches(card, filter) {
    if (filter.operator) {
      const results = filter.conditions.map((c) => cardMatches(card, c));
      return filter.operator === "OR" ? results.some(Boolean) : filter.operator === "AND" ? results.every(Boolean) : !results.some(Boolean);
    }
    const has = (text, q) => typeof text === "string" && text.toLowerCase().includes(String(q).toLowerCase());
    const names = [card.name?.full, ...(card.name?.components ?? []).map((c) => c.value)];
    const emails = Object.values(card.emails ?? {}).map((e) => e.address);
    return Object.entries(filter).every(([k, q]) => {
      if (k === "name") return names.some((n) => has(n, q));
      if (k === "email") return emails.some((a) => has(a, q));
      return [...names, ...emails].some((t) => has(t, q));
    });
  }

  function jmapMethod(name, args, ctx) {
    const writes_ = new Set(["Email/set", "EmailSubmission/set"]);
    if (writes_.has(name) && !ctx.write) return ["error", { type: "accountReadOnly" }];
    if ((name.startsWith("EmailSubmission/") || name.startsWith("Identity/")) && (!ctx.write || !ctx.using.includes(SUBMISSION_CAP))) return ["error", { type: "unknownMethod" }];
    if (name.startsWith("ContactCard/") && (!ctx.contacts || !ctx.using.includes(CONTACTS_CAP))) return ["error", { type: "unknownMethod" }];
    if (name.startsWith("ContactCard/") && name !== "ContactCard/query" && name !== "ContactCard/get") return ["error", { type: "accountReadOnly" }];
    if (args.accountId !== accountId) return ["error", { type: "accountNotFound" }];
    switch (name) {
      case "Mailbox/get":
        return { accountId, state: "m1", list: mailboxes, notFound: [] };
      case "Email/get": {
        if (!Array.isArray(args.ids)) return ["error", { type: "requestTooLarge" }];
        if (args.ids.length > maxObjectsInGet) return ["error", { type: "requestTooLarge" }];
        const props = args.properties ?? ["id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt", "messageId", "inReplyTo", "references", "sender", "from", "to", "cc", "bcc", "replyTo", "subject", "sentAt", "hasAttachment", "preview"];
        const snoozeOk = hooks.snooze && ctx.using.includes(SNOOZE_CAP);
        const bad = props.findIndex((p) => typeof p !== "string" || !(validEmailProperty(p) || (p === "snoozed" && snoozeOk)));
        if (bad >= 0) return ["error", { type: "invalidArguments", arguments: [`properties[${bad}:${props[bad]}]`] }];
        stats.emailGets.push({ ids: args.ids.length, properties: [...props] });
        // Bodies as Fastmail gives them: one text part; its value only with fetchTextBodyValues.
        const value = (e, p) => {
          if (p === "textBody") return [{ partId: "1", blobId: `B${e.id}-1`, type: e.bodyType ?? "text/plain" }];
          if (p === "bodyValues") return args.fetchTextBodyValues ? { 1: { value: e.body ?? "", isEncodingProblem: false, isTruncated: false } } : {};
          if (p === "attachments") return e.attachments ?? [];
          if (p === "sentAt") return e.sentAt ?? e.receivedAt;
          return e[p] ?? null;
        };
        const pick = (e) => Object.fromEntries([["id", e.id], ...props.map((p) => [p, value(e, p)])]);
        const list = args.ids.filter((id) => emails.has(id)).map((id) => pick(emails.get(id)));
        return { accountId, state: String(emailState), list, notFound: args.ids.filter((id) => !emails.has(id)) };
      }
      case "Email/changes": {
        const since = Number(args.sinceState);
        if (!Number.isFinite(since) || since < hooks.changesFloor) return ["error", { type: "cannotCalculateChanges" }];
        const all = emailLog.filter(([s]) => s > since);
        const page = all.slice(0, args.maxChanges ?? 500);
        const newState = page.length < all.length ? page[page.length - 1][0] : emailState;
        // As RFC 8621 says: one list per id. Created then changed is created; created then destroyed is neither.
        const first = new Map();
        const last = new Map();
        for (const [, id, type] of page) {
          if (!first.has(id)) first.set(id, type);
          last.set(id, type);
        }
        const created = [];
        const updated = [];
        const destroyed = [];
        for (const [id, type] of first) {
          if (last.get(id) === "destroyed") { if (type !== "created") destroyed.push(id); } else if (type === "created") created.push(id);
          else updated.push(id);
        }
        return { accountId, oldState: String(since), newState: String(newState), hasMoreChanges: page.length < all.length, created, updated, destroyed };
      }
      case "Email/query": {
        const unknown = Object.keys(args.filter ?? {}).filter((k) => k !== "inMailbox");
        if (unknown.length) return ["error", { type: "unsupportedFilter" }];
        const desc = args.sort?.[0]?.property === "receivedAt" && args.sort[0].isAscending === false;
        const found = [...emails.values()].filter((e) => !args.filter?.inMailbox || e.mailboxIds[args.filter.inMailbox]);
        if (desc) found.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || Number(b.id.slice(1)) - Number(a.id.slice(1)));
        return { accountId, queryState: "q", ids: found.map((e) => e.id).slice(0, args.limit ?? 256), position: 0 };
      }
      case "Email/set": {
        const out = { accountId, oldState: String(emailState), created: {}, updated: {}, destroyed: [], notCreated: {}, notUpdated: {}, notDestroyed: {} };
        for (const [cid, spec] of Object.entries(args.create ?? {})) {
          const [email, error] = createEmail(spec);
          if (error) out.notCreated[cid] = error;
          else {
            ctx.created.set(cid, email.id);
            out.created[cid] = { id: email.id, blobId: `B${email.id}`, threadId: email.threadId, size: 1000 };
            writes.push({ method: name, create: email.id });
          }
        }
        for (const [id, patch] of Object.entries(args.update ?? {})) {
          const email = emails.get(id);
          if (!email) { out.notUpdated[id] = { type: "notFound" }; continue; }
          const error = patchEmail(email, patch);
          if (error) out.notUpdated[id] = error;
          else { out.updated[id] = null; writes.push({ method: name, update: id, patch }); logChange(id, "updated"); }
        }
        for (const id of args.destroy ?? []) {
          if (!emails.delete(id)) out.notDestroyed[id] = { type: "notFound" };
          else { out.destroyed.push(id); writes.push({ method: name, destroy: id }); logChange(id, "destroyed"); }
        }
        emailState++;
        out.newState = String(emailState);
        pushState();
        return out;
      }
      case "Identity/get":
        return { accountId, state: "i1", list: identities, notFound: [] };
      case "EmailSubmission/set": {
        const out = { accountId, oldState: "s0", newState: "s1", created: {}, notCreated: {} };
        for (const [cid, spec] of Object.entries(args.create ?? {})) {
          const emailId = typeof spec.emailId === "string" && spec.emailId.startsWith("#") ? ctx.created.get(spec.emailId.slice(1)) : spec.emailId;
          const email = emailId && emails.get(emailId);
          const identity = identities.find((i) => i.id === spec.identityId);
          if (!email) { out.notCreated[cid] = { type: "invalidProperties", properties: ["emailId"] }; continue; }
          if (!identity) { out.notCreated[cid] = { type: "invalidProperties", properties: ["identityId"] }; continue; }
          if (!email.from?.some((p) => p.email.toLowerCase() === identity.email.toLowerCase())) { out.notCreated[cid] = { type: "forbiddenFrom" }; continue; }
          if (!email.to?.length && !email.cc?.length) { out.notCreated[cid] = { type: "noRecipients" }; continue; }
          if (hooks.failSubmissions > 0) { hooks.failSubmissions--; out.notCreated[cid] = { type: "forbiddenToSend", description: "test: sending refused" }; continue; }
          const id = `S${sent.length + 1}`;
          sent.push({ id, emailId: email.id, from: email.from[0].email, to: email.to.map((p) => p.email), cc: (email.cc ?? []).map((p) => p.email), subject: email.subject, body: email.body, messageId: email.messageId, inReplyTo: email.inReplyTo, references: email.references, attachments: (email.attachments ?? []).map((a) => a.blobId) });
          out.created[cid] = { id, undoStatus: "final" };
          const patch = args.onSuccessUpdateEmail?.[`#${cid}`];
          if (patch) {
            const error = patchEmail(email, patch);
            if (error) return ["error", { type: "invalidArguments", arguments: ["onSuccessUpdateEmail"] }];
          }
        }
        return out;
      }
      case "ContactCard/query": {
        const conditions = (f) => (f?.operator ? (Array.isArray(f.conditions) ? f.conditions.flatMap(conditions) : [null]) : [f]);
        const bad = conditions(args.filter ?? {}).some((c) => !c || Object.keys(c).some((k) => !CARD_FILTERS.has(k) || (hooks.textFilterOnly && k !== "text")));
        if (bad) return ["error", { type: "unsupportedFilter" }];
        stats.contactQueries.push(args.filter ?? {});
        const found = contacts.filter((c) => cardMatches(c, args.filter ?? {}));
        const limit = Number.isInteger(args.limit) && args.limit >= 0 ? args.limit : 256;
        return { accountId, queryState: "cq", canCalculateChanges: false, position: 0, ids: found.map((c) => c.id).slice(0, limit), total: found.length };
      }
      case "ContactCard/get": {
        let ids = args.ids;
        if (args["#ids"]) {
          const ref = args["#ids"];
          const from = ctx.results.get(ref.resultOf);
          if (!from || from.name !== ref.name || ref.path !== "/ids") return ["error", { type: "invalidResultReference" }];
          ids = from.result.ids;
        }
        if (!Array.isArray(ids) || ids.length > maxObjectsInGet) return ["error", { type: "requestTooLarge" }];
        const props = args.properties ?? [...CARD_PROPS];
        const bad = props.findIndex((p) => !CARD_PROPS.has(p));
        if (bad >= 0) return ["error", { type: "invalidArguments", arguments: [`properties[${bad}:${props[bad]}]`] }];
        const byId = new Map(contacts.map((c) => [c.id, c]));
        const list = ids.filter((id) => byId.has(id)).map((id) => Object.fromEntries([["id", id], ...props.map((p) => [p, byId.get(id)[p] ?? null])]));
        return { accountId, state: "c1", list, notFound: ids.filter((id) => !byId.has(id)) };
      }
      case "Thread/get": {
        if (!Array.isArray(args.ids) || args.ids.length > maxObjectsInGet) return ["error", { type: "requestTooLarge" }];
        const list = (args.ids ?? []).map((tid) => ({ id: tid, emailIds: [...emails.values()].filter((e) => e.threadId === tid).map((e) => e.id) }));
        return { accountId, state: "t", list, notFound: [] };
      }
      default:
        return ["error", { type: "unknownMethod" }];
    }
  }

  function calFromPath(path) {
    const m = path.match(/^\/dav\/calendars\/user\/[^/]+\/([^/]+)\/(.*)$/);
    return m ? { id: m[1], cal: calendars.get(m[1]), file: m[2] } : null;
  }

  function multistatus(inner) {
    return `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${inner}</D:multistatus>`;
  }
  const objResponse = (href, obj, withData = true) =>
    `<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop><D:getetag>"${obj.etag}"</D:getetag>` +
    (withData ? `<C:calendar-data>${esc(obj.data)}</C:calendar-data>` : "") +
    `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;

  function caldav(req, res, body) {
    const url = new URL(req.url, "http://x");
    const path = decodeURIComponent(url.pathname);
    if (!basicOk(req)) return send(res, 401, "unauthorized");
    if (req.method === "PROPFIND" && path === home) {
      stats.propfind++;
      let inner = `<D:response><D:href>${esc(home)}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      for (const [id, cal] of calendars) {
        inner += `<D:response><D:href>${esc(home + id + "/")}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype>` +
          `<D:displayname>${esc(cal.name)}</D:displayname><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>` +
          `<D:sync-token>https://example.test/sync/${id}-${cal.token}</D:sync-token></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      }
      inner += `<D:response><D:href>${esc(home + "Inbox/")}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:schedule-inbox/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      return send(res, 207, multistatus(inner), "application/xml");
    }
    const target = calFromPath(path);
    if (!target?.cal) return send(res, 404, "not found");
    const { cal, id } = target;
    if (req.method === "REPORT") {
      stats.reports++;
      if (/sync-collection/.test(body)) {
        const m = body.match(/sync-token>([^<]*)</);
        const since = m && m[1] ? Number(m[1].split("-").pop()) : 0;
        if (m && m[1] && (!m[1].includes(`/${id}-`) || since < (cal.minToken ?? 0))) return send(res, 403, `<D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>`, "application/xml");
        let inner = "";
        const latest = new Map();
        for (const entry of cal.log) if (entry.token > since) latest.set(entry.file, entry);
        if (!since) for (const file of cal.objects.keys()) latest.set(file, { file });
        for (const { file } of latest.values()) {
          const obj = cal.objects.get(file);
          const href = home + id + "/" + file;
          inner += obj ? objResponse(href, obj, false) : `<D:response><D:href>${esc(href)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`;
        }
        for (const href of hooks.syncHrefs) inner += `<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop><D:getetag>"x"</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
        inner += `<D:sync-token>https://example.test/sync/${id}-${cal.token}</D:sync-token>`;
        return send(res, 207, multistatus(inner), "application/xml");
      }
      if (/calendar-multiget/.test(body)) {
        const hrefs = [...body.matchAll(/<d:href>([^<]*)<\/d:href>/gi)].map((x) => x[1].replace(/&amp;/g, "&"));
        const inner = hrefs.map((href) => {
          const obj = cal.objects.get(decodeURIComponent(href).split("/").pop());
          return obj ? objResponse(href, obj) : `<D:response><D:href>${esc(href)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`;
        }).join("");
        return send(res, 207, multistatus(inner), "application/xml");
      }
      if (/calendar-query/.test(body)) {
        stats.ranges = (stats.ranges ?? 0) + (/time-range/.test(body) ? 1 : 0);
        const uid = body.match(/<c:text-match[^>]*>([^<]*)</i)?.[1];
        const range = body.match(/time-range start="(\w+)" end="(\w+)"/);
        const toMs = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13), +s.slice(13, 15));
        let inner = "";
        for (const [file, obj] of cal.objects) {
          const evs = parseEvents(obj.data);
          if (uid && !evs.some((e) => e.uid === uid)) continue;
          if (range && /<c:expand/.test(body)) {
            // As a CalDAV server's expand: each instance in the range, in UTC, with its RECURRENCE-ID.
            const data = expandIcs(obj.data, toMs(range[1]), toMs(range[2]));
            if (data) inner += objResponse(home + id + "/" + file, { ...obj, data });
            continue;
          }
          if (range && !evs.some((e) => e.start < toMs(range[2]) && Math.max(e.end, e.start + 1) > toMs(range[1]))) continue;
          inner += objResponse(home + id + "/" + file, obj);
        }
        return send(res, 207, multistatus(inner), "application/xml");
      }
      return send(res, 400, "unsupported report");
    }
    const obj = cal.objects.get(target.file);
    if (req.method === "GET") {
      if (!obj) return send(res, 404, "not found");
      res.setHeader("ETag", `"${obj.etag}"`);
      return send(res, 200, obj.data, "text/calendar");
    }
    if (req.method === "PUT") {
      const ifMatch = req.headers["if-match"];
      if (ifMatch && (!obj || ifMatch !== `"${obj.etag}"`)) return send(res, 412, "precondition failed");
      if (hooks.conflictPuts > 0) {
        // Someone else changed it just now: a new ETag, and this write is refused.
        hooks.conflictPuts--;
        obj.etag = `e${etagN++}`;
        return send(res, 412, "precondition failed");
      }
      puts.push({ path, data: body });
      api.setEvent(id, target.file, body);
      res.setHeader("ETag", `"${cal.objects.get(target.file).etag}"`);
      return send(res, obj ? 204 : 201, "");
    }
    if (req.method === "DELETE") {
      if (!obj) return send(res, 404, "not found");
      api.deleteEvent(id, target.file);
      return send(res, 204, "");
    }
    return send(res, 405, "method not allowed");
  }

  function send(res, status, body, type = "text/plain") {
    res.writeHead(status, { "Content-Type": type });
    res.end(body);
  }

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      if (url.pathname.startsWith("/dav/")) return caldav(req, res, body);
      const who = bearer(req);
      if (!who) return send(res, 401, "unauthorized");
      if (url.pathname === "/jmap/session") {
        stats.sessions++;
        return send(res, 200, JSON.stringify({
          username: user,
          apiUrl: `${base}/jmap/api/`,
          eventSourceUrl: `${base}/jmap/event/?types={types}&closeafter={closeafter}&ping={ping}`,
          downloadUrl: `${base}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
          uploadUrl: `${base}/jmap/upload/{accountId}/`,
          primaryAccounts: { "urn:ietf:params:jmap:core": accountId, "urn:ietf:params:jmap:mail": accountId, ...(contactsFor(who) ? { [CONTACTS_CAP]: accountId } : {}) },
          accounts: { [accountId]: { name: user, isPersonal: true, isReadOnly: !who.write, accountCapabilities: { "urn:ietf:params:jmap:mail": {}, ...(who.write ? { [SUBMISSION_CAP]: {} } : {}), ...(contactsFor(who) ? { [CONTACTS_CAP]: {} } : {}) } } },
          capabilities: { "urn:ietf:params:jmap:core": { maxObjectsInGet, maxCallsInRequest: 50 }, "urn:ietf:params:jmap:mail": {}, ...(who.write ? { [SUBMISSION_CAP]: {} } : {}), ...(contactsFor(who) ? { [CONTACTS_CAP]: {} } : {}), ...(hooks.snooze ? { [SNOOZE_CAP]: {} } : {}) },
          state: "s1",
          ...hooks.session,
        }), "application/json");
      }
      if (url.pathname === "/jmap/api/" && req.method === "POST") {
        stats.api++;
        const { using = [], methodCalls } = JSON.parse(body);
        const ctx = { write: who.write, contacts: contactsFor(who), using, created: new Map(), results: new Map() };
        const methodResponses = methodCalls.map(([name, args, tag]) => {
          const result = jmapMethod(name, args, ctx);
          if (!Array.isArray(result)) ctx.results.set(tag, { name, result });
          return Array.isArray(result) ? [result[0], result[1], tag] : [name, result, tag];
        });
        const answer = () => send(res, 200, JSON.stringify({ methodResponses, sessionState: "s1" }), "application/json");
        // A slow Fastmail: the work is done, the answer comes late (a client may give up first).
        if (hooks.delayMs && (!hooks.delayMethod || methodCalls.some(([name]) => name === hooks.delayMethod))) setTimeout(answer, hooks.delayMs).unref();
        else answer();
        return;
      }
      if (url.pathname === "/jmap/event/") {
        stats.eventSource++;
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(": hello\n\n");
        clients.add(res);
        const ping = Number(url.searchParams.get("ping")) || 0;
        const timer = ping ? setInterval(() => res.write(`event: ping\ndata: {"interval":${ping}}\n\n`), Math.min(ping, 1) * 1000) : null;
        timer?.unref();
        res.on("close", () => {
          clearInterval(timer);
          clients.delete(res);
        });
        return;
      }
      send(res, 404, "not found");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;

  const api = {
    base,
    sessionUrl: `${base}/jmap/session`,
    user,
    token,
    writeToken,
    password,
    puts,
    sent,
    writes,
    /** One stored email (for checks: its mailboxes and keywords). */
    email: (id) => emails.get(id) ?? null,
    emailsIn: (mailboxId) => [...emails.values()].filter((e) => e.mailboxIds[mailboxId]),
    stats,
    hooks,
    calendars,
    /** Adds an email (filled with defaults) and pushes the state change. */
    addEmail(partial) {
      const id = partial.id ?? `M${emailState + 1}`;
      const email = {
        id, threadId: `T${id}`, mailboxIds: { "mb-inbox": true }, keywords: {}, from: [{ name: "Sam Example", email: "sam@example.test" }],
        sender: null, to: [{ name: "User", email: user }], cc: [], replyTo: null, subject: "Hello", preview: "Hi there",
        receivedAt: new Date().toISOString(), messageId: [`${id}@example.test`], inReplyTo: null, references: null, hasAttachment: false,
        "header:List-Id:asText": null, "header:List-Unsubscribe": null, "header:Auto-Submitted:asText": null,
        "header:Precedence:asText": null, "header:X-Auto-Response-Suppress:asText": null, bcc: [],
        body: "Hi there", attachments: [],
        ...partial,
      };
      addStored(email);
      pushState();
      return email;
    },
    /**
     * Changes an email as the user would in Fastmail (another client): a patch such as
     * {"keywords/$seen": true} or {"mailboxIds/mb-inbox": null, "mailboxIds/mb-archive": true}.
     * Logged for Email/changes as updated; pushes the state change.
     */
    updateEmail(id, patch) {
      const email = emails.get(id);
      if (!email) throw new Error(`no email ${id}`);
      const error = patchEmail(email, patch);
      if (error) throw new Error(JSON.stringify(error));
      logChange(id, "updated");
      pushState();
      return email;
    },
    /** Destroys an email (emptied from Trash, or deleted for good); pushes the state change. */
    destroyEmail(id) {
      if (!emails.delete(id)) throw new Error(`no email ${id}`);
      logChange(id, "destroyed");
      pushState();
    },
    /** The server forgets every Email state up to now: Email/changes from any of them is cannotCalculateChanges. */
    forgetEmailStates() {
      hooks.changesFloor = emailState + 1;
    },
    /** A calendar's sync tokens up to now expire (valid-sync-token on the next sync-collection). */
    expireSync(calId) {
      const cal = calendars.get(calId);
      cal.minToken = cal.token + 1;
    },
    /** Adds a contact card: {name?: {full?, components?}, emails?: {id: {address, pref?}}}; returns its id. */
    addContact(card) {
      const id = card.id ?? `C${contacts.length + 1}`;
      contacts.push({ id, uid: `urn:uuid:${id}`, kind: "individual", addressBookIds: { AB1: true }, ...card });
      return id;
    },
    setEvent(calId, file, data) {
      const cal = calendars.get(calId);
      cal.token++;
      cal.objects.set(file, { data, etag: `e${etagN++}` });
      cal.log.push({ token: cal.token, file });
    },
    deleteEvent(calId, file) {
      const cal = calendars.get(calId);
      cal.token++;
      cal.objects.delete(file);
      cal.log.push({ token: cal.token, file });
    },
    setFailAuth(v) {
      failAuth = v;
    },
    clientCount: () => clients.size,
    async close() {
      for (const res of clients) res.end();
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    },
  };
  return api;
}

const utcStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const dateStamp = (ms) => utcStamp(ms).slice(0, 8);

/** One VEVENT's lines (UTC times; an all-day one as DATEs, its `start` a UTC midnight). */
function veventLines({ uid, summary = "Meeting", start, end, organizer, attendees = [], status, sequence = 0, created, location, description, tzid, allDay, rrule, exdates = [], recurrenceId }) {
  const local = (ms) => utcStamp(ms).replace("Z", "");
  const lines = [
    "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${utcStamp(Date.now())}`, `SUMMARY:${summary}`,
    allDay ? `DTSTART;VALUE=DATE:${dateStamp(start)}` : tzid ? `DTSTART;TZID=${tzid}:${local(start)}` : `DTSTART:${utcStamp(start)}`,
    allDay ? `DTEND;VALUE=DATE:${dateStamp(end)}` : tzid ? `DTEND;TZID=${tzid}:${local(end)}` : `DTEND:${utcStamp(end)}`,
    `SEQUENCE:${sequence}`,
  ];
  if (recurrenceId !== undefined) lines.push(`RECURRENCE-ID:${utcStamp(recurrenceId)}`);
  if (rrule) lines.push(`RRULE:${rrule}`);
  for (const x of exdates) lines.push(`EXDATE:${utcStamp(x)}`);
  if (created) lines.push(`CREATED:${utcStamp(created)}`);
  if (status) lines.push(`STATUS:${status}`);
  if (location) lines.push(`LOCATION:${location}`);
  if (description) lines.push(`DESCRIPTION:${description}`);
  if (organizer) lines.push(`ORGANIZER;CN=${organizer.name}:mailto:${organizer.address}`);
  for (const a of attendees) lines.push(`ATTENDEE;CN=${a.name};PARTSTAT=${a.partstat ?? "NEEDS-ACTION"};RSVP=TRUE:mailto:${a.address}`);
  lines.push("END:VEVENT");
  return lines;
}

/**
 * A small VCALENDAR with one VEVENT (UTC times). `rrule` (DAILY or WEEKLY, with INTERVAL, COUNT or
 * a UTC UNTIL) and `exdates` make it a series; `overrides` ([{recurrenceId, …the same fields}]) add
 * its changed occurrences.
 */
export function ics({ overrides = [], ...fields }) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Signals test//EN", ...veventLines(fields)];
  for (const o of overrides) lines.push(...veventLines({ ...fields, rrule: undefined, exdates: [], ...o }));
  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}

/**
 * A CalDAV expand of one object over [from, to): its instances that overlap, each a VEVENT in UTC
 * with a RECURRENCE-ID (a single event as it is), or null when none does. Series: DAILY and WEEKLY
 * RRULEs (INTERVAL, COUNT, UTC UNTIL), EXDATEs and overrides.
 */
export function expandIcs(data, from, to) {
  const blocks = data.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT\r?\n?/g) ?? [];
  const one = (block) => parseEvents(`BEGIN:VCALENDAR\r\n${block.trimEnd()}\r\nEND:VCALENDAR\r\n`)[0];
  const overlaps = (s, e) => s < to && Math.max(e, s + 1) > from;
  const out = [];
  const parsed = blocks.map((block) => ({ block, ev: one(block) })).filter((x) => x.ev);
  const overridden = new Set(parsed.filter((x) => x.ev.recurrenceId !== null).map((x) => x.ev.recurrenceId));
  for (const { block, ev } of parsed) {
    if (ev.recurrenceId !== null || !ev.rrule) {
      if (overlaps(ev.start, ev.end)) out.push(block.trimEnd());
      continue;
    }
    const rule = Object.fromEntries(ev.rrule.split(";").map((p) => p.split("=")));
    const step = (rule.FREQ === "WEEKLY" ? 7 : 1) * 86400_000 * (Number(rule.INTERVAL) || 1);
    const until = rule.UNTIL ? Date.UTC(+rule.UNTIL.slice(0, 4), +rule.UNTIL.slice(4, 6) - 1, +rule.UNTIL.slice(6, 8), +rule.UNTIL.slice(9, 11) || 0, +rule.UNTIL.slice(11, 13) || 0, +rule.UNTIL.slice(13, 15) || 0) : Infinity;
    const length = ev.end - ev.start;
    for (let k = 0, at = ev.start; at < to && at <= until && (!rule.COUNT || k < Number(rule.COUNT)); k++, at += step) {
      if (ev.exdates?.includes(at) || overridden.has(at) || !overlaps(at, at + length)) continue;
      const body = block.trimEnd().split(/\r?\n/).filter((l) => !/^(DTSTART|DTEND|RRULE|EXDATE|DURATION|RECURRENCE-ID)[;:]/.test(l));
      body.splice(1, 0, `DTSTART:${utcStamp(at)}`, `DTEND:${utcStamp(at + length)}`, `RECURRENCE-ID:${utcStamp(at)}`);
      out.push(body.join("\r\n"));
    }
  }
  if (!out.length) return null;
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Signals test//EN", ...out, "END:VCALENDAR"].join("\r\n") + "\r\n";
}
