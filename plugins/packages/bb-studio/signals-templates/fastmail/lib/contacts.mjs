// Contacts lookup for Forward's recipients, over JMAP for Contacts (RFC 9610): ContactCard/query by
// name or address, then ContactCard/get, in one request. It runs from actions/mail ("lookup") with
// the actions token, never the mail source's read-only one. It answers names and addresses only,
// at most CONTACTS_MAX, and keeps nothing: no cache, no log of what was asked or found.
import { jmapError } from "./jmap.mjs";

export const CONTACTS = "urn:ietf:params:jmap:contacts";
export const USING_CONTACTS = ["urn:ietf:params:jmap:core", CONTACTS];
/** The most people a lookup answers. */
export const CONTACTS_MAX = 20;
/** The longest query sent to Fastmail. */
export const QUERY_MAX = 100;

/** What the account answers when the token has no contacts: the feed shows only its own suggestions. */
export const NO_CONTACTS_NOTE = "Fastmail doesn't share contacts with this token (it needs the Contacts scope), so Forward suggests only recent people.";

/** An address the feed takes (feedActionInput): one @, a dot after it, no spaces or list separators, at most 320. */
const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const clean = (value, max) => String(value).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** The query as sent: one line, trimmed, at most QUERY_MAX characters; "" when there's nothing to look up. */
export function lookupQuery(value) {
  return typeof value === "string" ? clean(value, QUERY_MAX) : "";
}

/** The contacts account, or null when the session doesn't offer contacts to this token. */
export function contactsAccount(session) {
  if (!session?.capabilities?.[CONTACTS]) return null;
  const id = session.primaryAccounts?.[CONTACTS];
  return typeof id === "string" && id ? id : null;
}

/** A card's display name: JSContact name.full, else its name components (not separators) in order. */
export function cardName(card) {
  const name = card?.name;
  if (typeof name?.full === "string" && name.full.trim()) return clean(name.full, 200);
  const parts = (Array.isArray(name?.components) ? name.components : [])
    .filter((c) => c && c.kind !== "separator" && typeof c.value === "string" && c.value.trim())
    .map((c) => c.value.trim());
  return parts.length ? clean(parts.join(" "), 200) : "";
}

/** A card's addresses, preferred first (JSContact pref: 1 is most preferred; none is last). */
export function cardAddresses(card) {
  const emails = card?.emails && typeof card.emails === "object" ? Object.values(card.emails) : [];
  return emails
    .filter((e) => e && typeof e.address === "string")
    .map((e, i) => ({ address: e.address.trim(), pref: Number.isInteger(e.pref) ? e.pref : 101, i }))
    .filter((e) => e.address.length <= 320 && ADDRESS.test(e.address))
    .sort((a, b) => a.pref - b.pref || a.i - b.i)
    .map((e) => e.address);
}

/**
 * The people on `cards` (one per address, an address once), the closest to `query` first: a name or
 * address that starts with it, then one with a word that does, then the rest, each in Fastmail's order.
 */
export function peopleFrom(cards, query, max = CONTACTS_MAX) {
  const q = query.toLowerCase();
  const rank = ({ name, address }) => {
    const n = (name ?? "").toLowerCase();
    const a = address.toLowerCase();
    if (n.startsWith(q) || a.startsWith(q)) return 0;
    if (n.split(/[\s.'-]+/).some((w) => w.startsWith(q)) || a.split(/[@._+-]+/).some((w) => w.startsWith(q))) return 1;
    return 2;
  };
  const seen = new Set();
  const people = [];
  for (const card of cards) {
    const name = cardName(card);
    for (const address of cardAddresses(card)) {
      const key = address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      people.push({ ...(name ? { name } : {}), address, order: people.length });
    }
  }
  return people
    .map((p) => ({ ...p, rank: rank(p) }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, max)
    .map(({ name, address }) => ({ ...(name ? { name } : {}), address }));
}

const byName = (q) => ({ operator: "OR", conditions: [{ name: q }, { email: q }] });

/** One ContactCard/query + /get request for `filter`; the cards, or throws the method's error. */
async function findCards(jmap, accountId, filter, limit) {
  const responses = await jmap.call([
    ["ContactCard/query", { accountId, filter, limit }, "q"],
    ["ContactCard/get", { accountId, "#ids": { resultOf: "q", name: "ContactCard/query", path: "/ids" }, properties: ["id", "name", "emails"] }, "g"],
  ], USING_CONTACTS);
  for (const [name, result, tag] of responses) {
    if (name === "error") throw jmapError(tag === "q" ? "ContactCard/query" : "ContactCard/get", result);
  }
  const got = responses.find(([, , tag]) => tag === "g")?.[1];
  return Array.isArray(got?.list) ? got.list : [];
}

/**
 * The contacts whose name or address matches `query`: {available, people, note}. `available` is false
 * (with a note saying why) when the token's session offers no contacts. A server that refuses the
 * name-or-address filter is asked again with its free-text one (RFC 9610 `text`).
 */
export async function searchContacts(jmap, query, { max = CONTACTS_MAX } = {}) {
  const q = lookupQuery(query);
  const accountId = contactsAccount(jmap.session);
  if (!accountId) return { available: false, people: [], note: NO_CONTACTS_NOTE };
  if (!q) return { available: true, people: [], note: null };
  let cards;
  try {
    cards = await findCards(jmap, accountId, byName(q), max);
  } catch (err) {
    if (err.type !== "unsupportedFilter" && err.type !== "invalidArguments") throw err;
    cards = await findCards(jmap, accountId, { text: q }, max);
  }
  return { available: true, people: peopleFrom(cards, q, max), note: null };
}
