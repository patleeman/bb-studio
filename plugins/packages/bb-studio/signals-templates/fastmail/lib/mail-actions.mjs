// Mail actions on one message, over JMAP: send the drafted reply, forward it, archive the thread,
// mark it read.
// They run from a feed email card (actions/mail) with a token that may write, which is never the
// mail source's read-only one: settings.actionsTokenKey from settings.actionsCredentialsCommand or
// settings.actionsCredentialsFile.
//
// Each action is safe to run twice. Archive and Mark read check first and change only what still
// needs it. Send and Forward stamp the new message with a Message-ID made from the key, the message
// (and a forward's recipients), and look for it in Sent and Drafts before sending: one that already
// went out is reported as sent, never sent again; a draft left by a failed attempt is removed and
// sent fresh. A lock file in state/ makes a second run for the same message wait for the first.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Jmap, SUBMISSION, USING_MAIL, USING_SUBMISSION, jmapError } from "./jmap.mjs";
import { credentialsWhere, lower, readSecrets, sourceDir } from "./util.mjs";

export const MAIL_ACTIONS = ["send", "forward", "archive", "read"];

export const ACTIONS_DEFAULTS = {
  sessionUrl: "https://api.fastmail.com/jmap/session",
  actionsCredentialsFile: "~/.config/staff/fastmail-actions.env",
  actionsCredentialsCommand: null,
  actionsTokenKey: "FASTMAIL_ACTIONS_TOKEN",
};

/** A failure the card shows as it is. */
export class ActionError extends Error {}

const TOKEN_HELP = "Mail actions need a Fastmail API token with Email (read and write) and Email submission";

/**
 * A connected Jmap for actions, or throws an ActionError naming what's missing (never a value).
 * Archive and Mark read need a writable mail account; Send needs Email submission too.
 */
export async function openActions(settings, { needsSubmission, timeoutMs }) {
  const where = { credentialsCommand: settings.actionsCredentialsCommand, credentialsFile: settings.actionsCredentialsFile };
  let token;
  try {
    token = readSecrets(where, [settings.actionsTokenKey])[settings.actionsTokenKey];
  } catch (err) {
    throw new ActionError(err.message);
  }
  if (!token) throw new ActionError(`${TOKEN_HELP}: save one as ${settings.actionsTokenKey} in ${credentialsWhere(where)}.`);
  const jmap = new Jmap({ sessionUrl: settings.sessionUrl, token, timeoutMs });
  try {
    await jmap.connect();
  } catch (err) {
    if (err.isAuth) throw new ActionError(`Fastmail refused the actions token (HTTP ${err.status}). ${TOKEN_HELP}.`);
    throw err;
  }
  const account = jmap.session.accounts?.[jmap.accountId];
  if (account?.isReadOnly) throw new ActionError(`The actions token is read-only. ${TOKEN_HELP}.`);
  if (needsSubmission && !jmap.session.capabilities?.[SUBMISSION]) {
    throw new ActionError(`The actions token can't send. ${TOKEN_HELP}.`);
  }
  return jmap;
}

/** Runs method calls in one request; returns the responses by tag, throwing on a method error. */
async function batch(jmap, calls, using = USING_MAIL) {
  const responses = await jmap.call(calls.map(([name, args, tag]) => [name, { accountId: jmap.accountId, ...args }, tag]), using);
  const byTag = {};
  for (const [name, result, tag] of responses) {
    if (name === "error") throw jmapError(calls.find((c) => c[2] === tag)?.[0] ?? "JMAP", result);
    byTag[tag] = result;
  }
  return byTag;
}

/** The SetError for `id` in a /set response, as a short reason, or null when it worked. */
function setFailure(result, id, how) {
  const failed = result?.[how]?.[id];
  if (!failed) return null;
  return [failed.type, failed.description, Array.isArray(failed.properties) ? `[${failed.properties.join(", ")}]` : ""].filter(Boolean).join(" ").slice(0, 300);
}

async function mailboxRoles(jmap) {
  const { list } = await jmap.one("Mailbox/get", { properties: ["id", "role", "name"] });
  const byRole = {};
  for (const box of list) if (box.role && !byRole[box.role]) byRole[box.role] = box.id;
  return byRole;
}

/** The message, or an ActionError when it's gone from Fastmail. */
async function message(jmap, emailId, properties) {
  if (typeof emailId !== "string" || !emailId) throw new ActionError("The card names no Fastmail message.");
  const { list } = await jmap.one("Email/get", { ids: [emailId], properties: ["id", ...properties] });
  if (!list.length) throw new ActionError("The message is gone from Fastmail (deleted or moved to another account).");
  return list[0];
}

/** Every message in the message's thread, with `properties`. */
async function threadMessages(jmap, email, properties) {
  const { list: threads } = await jmap.one("Thread/get", { ids: [email.threadId] });
  const ids = threads[0]?.emailIds ?? [email.id];
  return jmap.getAll("Email", ids, ["id", ...properties]);
}

/** Moves the thread's messages that are in the Inbox to the Archive. */
export async function archiveThread(jmap, { emailId }) {
  const email = await message(jmap, emailId, ["threadId", "mailboxIds"]);
  const roles = await mailboxRoles(jmap);
  if (!roles.archive) throw new ActionError("Fastmail has no Archive folder to move it to.");
  if (!roles.inbox) throw new ActionError("Fastmail has no Inbox.");
  const inInbox = (await threadMessages(jmap, email, ["mailboxIds"])).filter((e) => e.mailboxIds?.[roles.inbox]);
  if (!inInbox.length) return { outcome: "already_archived", note: "Already archived" };
  const update = Object.fromEntries(inInbox.map((e) => [e.id, { [`mailboxIds/${roles.inbox}`]: null, [`mailboxIds/${roles.archive}`]: true }]));
  const { set } = await batch(jmap, [["Email/set", { update }, "set"]]);
  const failed = inInbox.map((e) => setFailure(set, e.id, "notUpdated")).find(Boolean);
  if (failed) throw new ActionError(`Fastmail didn't archive it: ${failed}`);
  return { outcome: "archived", note: "Archived" };
}

/** Marks the thread's unread messages read. */
export async function markThreadRead(jmap, { emailId }) {
  const email = await message(jmap, emailId, ["threadId", "keywords"]);
  const unread = (await threadMessages(jmap, email, ["keywords"])).filter((e) => !e.keywords?.$seen);
  if (!unread.length) return { outcome: "already_read", note: "Already read" };
  const update = Object.fromEntries(unread.map((e) => [e.id, { "keywords/$seen": true }]));
  const { set } = await batch(jmap, [["Email/set", { update }, "set"]]);
  const failed = unread.map((e) => setFailure(set, e.id, "notUpdated")).find(Boolean);
  if (failed) throw new ActionError(`Fastmail didn't mark it read: ${failed}`);
  return { outcome: "read", note: "Marked read" };
}

/**
 * The Message-ID a reply or forward gets: the same for the same key, message and (for a forward)
 * recipients, so a retry finds what was sent. Another recipient is another forward.
 */
export function stampMessageId(kind, key, emailId, address, recipients = []) {
  const who = recipients.map((r) => lower(r.email ?? r.address)).sort().join(",");
  const hash = createHash("sha256").update([kind, key, emailId, who].join("\u0000")).digest("hex").slice(0, 32);
  const domain = String(address).split("@")[1] || "studio.invalid";
  return `studio-${kind}-${hash}@${domain}`;
}

const prefixed = (prefix, subject) => (new RegExp(`^\\s*${prefix}:`, "i").test(subject ?? "") ? subject : `${prefix}: ${subject ?? ""}`.trim());
/** [{name?, address}] (the card's people) as JMAP EmailAddress objects; anything without an @ is dropped. */
const people = (list) => (Array.isArray(list) ? list : []).filter((p) => p && typeof p.address === "string" && /^[^\s@]+@[^\s@]+$/.test(p.address.trim()))
  .map((p) => ({ ...(p.name ? { name: String(p.name).slice(0, 200) } : {}), email: p.address.trim() }));

/** The identity to send as: the one the message was addressed to, else the account's own, else the first. */
function pickIdentity(identities, email, username) {
  const addressed = new Set([...(email.to ?? []), ...(email.cc ?? [])].map((p) => lower(p.email)));
  return identities.find((i) => addressed.has(lower(i.email)))
    ?? identities.find((i) => lower(i.email) === lower(username))
    ?? identities[0];
}

/** The newest messages (up to 200 per folder) in `mailboxIds` whose Message-ID is `messageId`. */
async function recentWithMessageId(jmap, mailboxIds, messageId) {
  const ids = new Set();
  for (const inMailbox of mailboxIds) {
    const res = await jmap.one("Email/query", { filter: { inMailbox }, sort: [{ property: "receivedAt", isAscending: false }], limit: 200 });
    for (const id of res.ids) ids.add(id);
  }
  if (!ids.size) return [];
  const list = await jmap.getAll("Email", [...ids], ["messageId", "keywords"]);
  return list.filter((e) => (e.messageId ?? []).includes(messageId));
}

/**
 * Holds a lock file in state/ while `work` runs. A second run waits up to `waitMs` for the first
 * (then its own check finds the message sent); past that it is refused. A lock older than 2 minutes
 * is stale (its run was killed).
 */
async function withLock(name, work, waitMs = 8_000) {
  const folder = join(sourceDir(), "state");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${name}.lock`);
  const until = Date.now() + waitMs;
  let fd;
  for (;;) {
    try {
      if (Date.now() - statSync(path).mtimeMs > 120_000) rmSync(path, { force: true });
    } catch { /* no lock */ }
    try {
      fd = openSync(path, "wx", 0o600);
      break;
    } catch {
      if (Date.now() > until) throw new ActionError("This message is already being sent.");
      await new Promise((done) => setTimeout(done, 150));
    }
  }
  // Also let go when the action's deadline ends the process mid-request.
  const release = () => { try { closeSync(fd); } catch { /* closed */ } rmSync(path, { force: true }); };
  process.once("exit", release);
  try {
    return await work();
  } finally {
    process.off("exit", release);
    release();
  }
}

/**
 * Sends a new message once: `build(roles)` gives its Email/set create (without mailboxIds,
 * keywords, from or messageId); it goes out from `identity`, stamped `messageId`, and is filed in
 * Sent; `original` then gets `keyword`. Returns {sent: false} when it went out before.
 */
async function sendOnce(jmap, { identity, messageId, original, keyword, build }) {
  return withLock(createHash("sha256").update(messageId).digest("hex").slice(0, 24), async () => {
    const roles = await mailboxRoles(jmap);
    if (!roles.drafts || !roles.sent) throw new ActionError("Fastmail has no Drafts or Sent folder.");
    // Sent before (a retry, a second tap, a run that timed out after Fastmail took it)? Looked up by
    // folder, not by search: the search index can lag behind a send that just happened.
    const found = await recentWithMessageId(jmap, [roles.sent, roles.drafts], messageId);
    if (found.some((e) => !e.keywords?.$draft)) return { sent: false };
    const calls = [];
    if (found.length) calls.push(["Email/set", { destroy: found.map((e) => e.id) }, "clean"]);
    const draft = {
      ...build(),
      mailboxIds: { [roles.drafts]: true },
      keywords: { $draft: true, $seen: true },
      from: [{ ...(identity.name ? { name: identity.name } : {}), email: identity.email }],
      messageId: [messageId],
    };
    calls.push(
      ["Email/set", { create: { message: draft } }, "draft"],
      ["EmailSubmission/set", {
        create: { send: { identityId: identity.id, emailId: "#message" } },
        onSuccessUpdateEmail: { "#send": { [`mailboxIds/${roles.drafts}`]: null, [`mailboxIds/${roles.sent}`]: true, "keywords/$draft": null } },
      }, "submit"],
    );
    const res = await batch(jmap, calls, USING_SUBMISSION);
    const draftFailed = setFailure(res.draft, "message", "notCreated");
    if (draftFailed) throw new ActionError(`Fastmail didn't take the message: ${draftFailed}`);
    const submitFailed = setFailure(res.submit, "send", "notCreated");
    const created = res.draft?.created?.message?.id;
    if (submitFailed || !res.submit?.created?.send) {
      // Not sent: take the draft away again, so nothing half-done is left, and say why.
      if (created) await batch(jmap, [["Email/set", { destroy: [created] }, "undo"]]).catch(() => {});
      throw new ActionError(`Fastmail didn't send it: ${submitFailed ?? "no submission was created"}`);
    }
    // The original was answered or forwarded; a failure here doesn't undo the send.
    await batch(jmap, [["Email/set", { update: { [original.id]: { [`keywords/${keyword}`]: true, "keywords/$seen": true } } }, "mark"]]).catch(() => {});
    return { sent: true };
  });
}

async function sender(jmap, email, expectFrom) {
  if (expectFrom && lower(expectFrom) !== lower(email.from?.[0]?.email)) {
    throw new ActionError("The card doesn't match the message in Fastmail (a different sender); nothing was sent.");
  }
  const { list: identities } = await jmap.one("Identity/get", {}, USING_SUBMISSION);
  const identity = pickIdentity(identities, email, jmap.username);
  if (!identity) throw new ActionError("The Fastmail account has no identity to send from.");
  return identity;
}

const ADDRESS_PROPS = ["threadId", "from", "replyTo", "to", "cc", "subject", "messageId", "references"];
const listOf = (people_) => people_.map((r) => r.email).join(", ");

/**
 * Sends `body` as a reply to the message, from the identity it was addressed to, threaded with
 * In-Reply-To and References, and files it in Sent; the message gets $answered. `expectFrom`: the
 * sender the card shows; a message from someone else is refused (the card doesn't match it).
 * `to` and `cc` (the draft's) replace the default recipients (the message's Reply-To, else From).
 */
export async function sendReply(jmap, { emailId, key, body, subject, to, cc, expectFrom }) {
  if (typeof body !== "string" || !body.trim()) throw new ActionError("The reply is empty.");
  if (typeof key !== "string" || !key) throw new ActionError("The action has no key.");
  const email = await message(jmap, emailId, ADDRESS_PROPS);
  const identity = await sender(jmap, email, expectFrom);
  const recipients = people(to).length ? people(to) : (email.replyTo?.length ? email.replyTo : email.from ?? []).map(({ name, email: address }) => ({ ...(name ? { name } : {}), email: address }));
  if (!recipients.length) throw new ActionError("The message has no sender to reply to.");
  const parentIds = email.messageId ?? [];
  const { sent } = await sendOnce(jmap, {
    identity, original: email, keyword: "$answered",
    messageId: stampMessageId("reply", key, email.id, identity.email),
    build: () => ({
      to: recipients,
      ...(people(cc).length ? { cc: people(cc) } : {}),
      subject: typeof subject === "string" && subject.trim() ? subject.trim() : prefixed("Re", email.subject),
      ...(parentIds.length ? { inReplyTo: parentIds, references: [...(email.references ?? []), ...parentIds].slice(-50) } : {}),
      bodyValues: { body: { value: body } },
      textBody: [{ partId: "body", type: "text/plain" }],
    }),
  });
  return sent ? { outcome: "sent", note: `Sent to ${listOf(recipients)}`.slice(0, 300) } : { outcome: "already_sent", note: "Already sent" };
}

/** The message's text: its text/plain body, or its HTML body as rough text. */
function plainText(email) {
  const values = email.bodyValues ?? {};
  const parts = (email.textBody ?? []).map((p) => ({ type: p.type, value: values[p.partId]?.value ?? "" }));
  return parts.map((p) => (p.type === "text/html"
    ? p.value.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    : p.value)).join("\n").trim();
}

const who = (list) => (list ?? []).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email)).join(", ");

/**
 * Forwards the message to `to` (1–20 people), inline: the optional `note`, then the usual
 * "Forwarded message" header block and the message's text. Its attachments go along by blob, as
 * Fastmail does. The message gets $forwarded. The same key, message and recipients forward once.
 */
export async function forwardMessage(jmap, { emailId, key, to, note, expectFrom }) {
  if (typeof key !== "string" || !key) throw new ActionError("The action has no key.");
  const recipients = people(to);
  if (!recipients.length) throw new ActionError("Forward needs someone to send it to.");
  if (recipients.length > 20) throw new ActionError("Forward goes to at most 20 people.");
  const { list } = await jmap.one("Email/get", {
    ids: [typeof emailId === "string" ? emailId : ""],
    properties: ["id", ...ADDRESS_PROPS, "sentAt", "receivedAt", "textBody", "bodyValues", "attachments"],
    fetchTextBodyValues: true, maxBodyValueBytes: 256_000,
  });
  if (!list.length) throw new ActionError("The message is gone from Fastmail (deleted or moved to another account).");
  const email = list[0];
  const identity = await sender(jmap, email, expectFrom);
  const header = [
    "---------- Forwarded message ----------",
    `From: ${who(email.from)}`,
    `Date: ${new Date(email.sentAt ?? email.receivedAt).toUTCString()}`,
    `Subject: ${email.subject ?? ""}`,
    `To: ${who(email.to)}`,
    ...(email.cc?.length ? [`Cc: ${who(email.cc)}`] : []),
  ].join("\n");
  const text = [typeof note === "string" && note.trim() ? note.trim() : null, `${header}\n\n${plainText(email)}`].filter(Boolean).join("\n\n");
  const attachments = (email.attachments ?? []).filter((a) => a.blobId).slice(0, 50)
    .map((a) => ({ blobId: a.blobId, type: a.type, ...(a.name ? { name: a.name } : {}), disposition: "attachment" }));
  const { sent } = await sendOnce(jmap, {
    identity, original: email, keyword: "$forwarded",
    messageId: stampMessageId("forward", key, email.id, identity.email, recipients),
    build: () => ({
      to: recipients,
      subject: prefixed("Fwd", email.subject),
      ...(email.messageId?.length ? { references: [...(email.references ?? []), ...email.messageId].slice(-50) } : {}),
      bodyValues: { body: { value: text } },
      textBody: [{ partId: "body", type: "text/plain" }],
      ...(attachments.length ? { attachments } : {}),
    }),
  });
  return sent ? { outcome: "forwarded", note: `Forwarded to ${listOf(recipients)}`.slice(0, 300) } : { outcome: "already_forwarded", note: "Already forwarded" };
}

/**
 * The action's input from stdin, in any of its shapes, the first given winning:
 * - plain: {key, email: {emailId, expectFrom?}, reply: {body, subject?, to?, cc?}, forward: {to, note?}};
 * - Studio's script action: {key, item: {key, payload}, edits, input: {forward: {to, note?}}, event}, where
 *   `event` is Signals' own stored mail.new event for the card (its emailId is trusted over the payload's);
 * - a card's: item.payload.mail.emailId, payload.from, payload.draft, edits "draft.body", "draft.subject".
 */
export function actionInput(input) {
  const item = input?.item ?? {};
  const payload = item.payload ?? {};
  const edits = input?.edits ?? {};
  const asked = input?.input ?? {};
  const event = input?.event ?? {};
  const draft = payload.draft ?? {};
  const str = (...values) => values.find((v) => typeof v === "string");
  // "a@x, b@y" as typed into a card, or a list of people.
  const toPeople = (v) => (typeof v === "string" ? v.split(/[,;\s]+/).filter(Boolean).map((address) => ({ address })) : v);
  return {
    key: str(input?.key, item.key),
    emailId: str(input?.email?.emailId, event.data?.emailId, payload.mail?.emailId),
    expectFrom: str(input?.email?.expectFrom, event.from?.address, payload.from?.address),
    reply: {
      body: str(input?.reply?.body, edits["draft.body"], draft.body),
      subject: str(input?.reply?.subject, edits["draft.subject"], draft.subject),
      to: toPeople(input?.reply?.to ?? draft.to),
      cc: toPeople(input?.reply?.cc ?? draft.cc),
    },
    forward: {
      to: toPeople(input?.forward?.to ?? asked.forward?.to ?? edits["forward.to"]),
      note: str(input?.forward?.note, asked.forward?.note, edits["forward.note"]),
    },
  };
}

/** A request that hit the time limit, as the card says it. */
export function timeoutNote(action) {
  return action === "send" || action === "forward"
    ? `Fastmail didn't answer in time. The ${action === "send" ? "reply" : "forward"} may have gone out: Try again checks Sent first and never sends it twice.`
    : "Fastmail didn't answer in time. Try again.";
}

export const isTimeout = (err) => err?.name === "TimeoutError" || err?.name === "AbortError" || /timed? ?out/i.test(String(err?.message));
