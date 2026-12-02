// A small iCalendar (RFC 5545) reader for VEVENTs, and the PARTSTAT edit for answering invites.
import { lower } from "./util.mjs";

/** Unfolds continuation lines (a CRLF followed by a space or tab). */
export const unfold = (text) => text.replace(/\r?\n[ \t]/g, "");

const unescapeText = (v) => v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");

/** One content line: NAME;PARAM=a;PARAM2="b":value → {name, params, value}. */
export function parseLine(line) {
  let i = 0;
  let inQuote = false;
  let colon = -1;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) {
      colon = i;
      break;
    }
  }
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const parts = head.match(/(?:[^;"]|"[^"]*")+/g) ?? [];
  const name = parts.shift().toUpperCase();
  const params = {};
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name, params, value };
}

/** The components of a calendar: [{type, props: [{name, params, value}], children}]. */
export function parseComponents(text) {
  const root = { type: "ROOT", props: [], children: [] };
  const stack = [root];
  for (const line of unfold(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const prop = parseLine(line);
    if (!prop) continue;
    const top = stack[stack.length - 1];
    if (prop.name === "BEGIN") {
      const comp = { type: prop.value.toUpperCase(), props: [], children: [] };
      top.children.push(comp);
      stack.push(comp);
    } else if (prop.name === "END") {
      if (stack.length > 1) stack.pop();
    } else {
      top.props.push(prop);
    }
  }
  return root.children;
}

// Windows zone names some servers still write, mapped to IANA.
const WINDOWS_ZONES = {
  "Eastern Standard Time": "America/New_York", "Central Standard Time": "America/Chicago",
  "Mountain Standard Time": "America/Denver", "Pacific Standard Time": "America/Los_Angeles",
  "GMT Standard Time": "Europe/London", "W. Europe Standard Time": "Europe/Berlin",
  "Romance Standard Time": "Europe/Paris", "Central European Standard Time": "Europe/Warsaw",
  "India Standard Time": "Asia/Kolkata", "China Standard Time": "Asia/Shanghai",
  "Tokyo Standard Time": "Asia/Tokyo", "AUS Eastern Standard Time": "Australia/Sydney",
  UTC: "UTC",
};

const zoneOk = (tz) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** The UTC offset (ms) of a zone at an instant. */
function offsetAt(utcMs, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
  );
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return local - utcMs;
}

/** A wall-clock time in a zone, as ms since epoch. */
export function zonedToUtc(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = guess - offsetAt(guess, tz);
  return guess - offsetAt(first, tz);
}

/**
 * A DATE or DATE-TIME property as {ms, allDay, tz}. Floating times and unknown zones use
 * `fallbackTz` (the settings' timezone).
 */
export function parseDate(prop, fallbackTz = "UTC") {
  if (!prop) return null;
  const v = prop.value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (h === undefined || prop.params.VALUE === "DATE") {
    return { ms: zonedToUtc(+y, +mo, +d, 0, 0, 0, fallbackTz), allDay: true, tz: fallbackTz };
  }
  if (z) return { ms: Date.UTC(+y, +mo - 1, +d, +h, +mi, +s), allDay: false, tz: "UTC" };
  let tz = prop.params.TZID?.replace(/^\/[^/]+\/[^/]+\//, "") ?? fallbackTz; // strip /vendor/prefix/ forms
  tz = WINDOWS_ZONES[tz] ?? tz;
  if (!zoneOk(tz)) tz = fallbackTz;
  return { ms: zonedToUtc(+y, +mo, +d, +h, +mi, +s, tz), allDay: false, tz };
}

/** ISO 8601 durations such as PT30M, P1D, -PT15M → ms. */
export function parseDuration(v) {
  const m = String(v ?? "").match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const [, sign, w, d, h, mi, s] = m;
  const ms = ((+w || 0) * 7 * 86400 + (+d || 0) * 86400 + (+h || 0) * 3600 + (+mi || 0) * 60 + (+s || 0)) * 1000;
  return sign === "-" ? -ms : ms;
}

const CONFERENCE = /https:\/\/[^\s"<>\\]*(?:zoom\.us\/(?:j|my|w)\/|meet\.google\.com\/|teams\.microsoft\.com\/l\/meetup-join|teams\.live\.com\/meet|[\w.-]*webex\.com\/(?:meet|join|[\w.-]+\/j\.php)|whereby\.com\/|meet\.jit\.si\/|around\.co\/|app\.chime\.aws\/meetings|facetime\.apple\.com\/join)[^\s"<>\\]*/i;

/** The first video-call link in an event (conference properties first, then location, URL, description). */
export function conferenceLink(props) {
  const get = (name) => props.filter((p) => p.name === name).map((p) => unescapeText(p.value));
  for (const v of [...get("CONFERENCE"), ...get("X-GOOGLE-CONFERENCE"), ...get("X-MICROSOFT-SKYPETEAMSMEETINGURL")]) {
    if (/^https?:\/\//i.test(v)) return v.trim();
  }
  for (const v of [...get("LOCATION"), ...get("URL"), ...get("DESCRIPTION")]) {
    const m = v.match(CONFERENCE);
    if (m) return m[0].replace(/[).,;]+$/, "");
  }
  return null;
}

const mailto = (v) => lower(String(v ?? "").replace(/^mailto:/i, ""));

const STATUS = { "ACCEPTED": "accepted", "DECLINED": "declined", "TENTATIVE": "tentative", "NEEDS-ACTION": "none", "DELEGATED": "none" };

/**
 * The VEVENTs of a calendar object, normalized. `me` is a Set of the user's addresses (lowercase).
 * Each: {uid, recurrenceId, summary, start, end, allDay, tz, status, sequence, created, lastModified,
 *        location, conference, organizer, attendees, myStatus, iAmOrganizer, recurring}.
 */
export function parseEvents(text, { me = new Set(), fallbackTz = "UTC" } = {}) {
  const out = [];
  for (const cal of parseComponents(text)) {
    for (const comp of cal.type === "VCALENDAR" ? cal.children : [cal]) {
      if (comp.type !== "VEVENT") continue;
      const props = comp.props;
      const one = (name) => props.find((p) => p.name === name);
      const text1 = (name) => (one(name) ? unescapeText(one(name).value).trim() : "");
      const start = parseDate(one("DTSTART"), fallbackTz);
      if (!start) continue;
      let end = parseDate(one("DTEND"), fallbackTz)?.ms;
      if (end === undefined) {
        const dur = parseDuration(one("DURATION")?.value);
        end = start.ms + (dur ?? (start.allDay ? 86400_000 : 0));
      }
      const organizerProp = one("ORGANIZER");
      const organizer = organizerProp
        ? { name: organizerProp.params.CN || mailto(organizerProp.value), address: mailto(organizerProp.value) }
        : null;
      const attendees = props
        .filter((p) => p.name === "ATTENDEE")
        .map((p) => ({
          name: p.params.CN || mailto(p.value),
          address: mailto(p.value),
          status: STATUS[(p.params.PARTSTAT || "NEEDS-ACTION").toUpperCase()] ?? "none",
          role: (p.params.ROLE || "REQ-PARTICIPANT").toUpperCase(),
        }));
      const mine = attendees.find((a) => me.has(a.address));
      const iAmOrganizer = organizer ? me.has(organizer.address) : true;
      out.push({
        uid: text1("UID"),
        recurrenceId: one("RECURRENCE-ID") ? parseDate(one("RECURRENCE-ID"), fallbackTz)?.ms ?? null : null,
        summary: text1("SUMMARY") || "(no title)",
        start: start.ms,
        end,
        allDay: start.allDay,
        tz: start.tz,
        status: (text1("STATUS") || "CONFIRMED").toUpperCase(),
        sequence: Number(text1("SEQUENCE")) || 0,
        created: parseDate(one("CREATED"))?.ms ?? null,
        lastModified: parseDate(one("LAST-MODIFIED"))?.ms ?? parseDate(one("DTSTAMP"))?.ms ?? null,
        location: text1("LOCATION") || null,
        conference: conferenceLink(props),
        organizer,
        attendees,
        myStatus: mine ? mine.status : iAmOrganizer ? "accepted" : null,
        iAmOrganizer,
        recurring: Boolean(one("RRULE") || one("RDATE")),
      });
    }
  }
  return out;
}

const PARTSTAT = { accepted: "ACCEPTED", declined: "DECLINED", tentative: "TENTATIVE" };

/**
 * Sets the user's PARTSTAT on every VEVENT in a calendar object (the master and its overrides).
 * Returns {ics, changed}; `changed` is false when the user isn't an attendee. Keeps every other
 * line byte-for-byte; the attendee line is rewritten (and folded) with RSVP removed.
 */
export function setPartstat(ics, me, answer) {
  const value = PARTSTAT[answer];
  if (!value) throw new Error(`answer must be accepted, declined or tentative, not ${answer}`);
  const eol = ics.includes("\r\n") ? "\r\n" : "\n";
  const lines = unfold(ics).split(/\r?\n/);
  let changed = false;
  let inEvent = false;
  const out = lines.map((line) => {
    if (/^BEGIN:VEVENT$/i.test(line)) inEvent = true;
    if (/^END:VEVENT$/i.test(line)) inEvent = false;
    if (!inEvent || !/^ATTENDEE[;:]/i.test(line)) return line;
    const prop = parseLine(line);
    if (!prop || !me.has(mailto(prop.value))) return line;
    changed = true;
    const params = { ...prop.params, PARTSTAT: value };
    delete params.RSVP;
    const head = ["ATTENDEE", ...Object.entries(params).map(([k, v]) => `${k}=${/[;:,]/.test(v) ? `"${v}"` : v}`)].join(";");
    return `${head}:${prop.value}`;
  });
  return { ics: out.map((l) => fold(l, eol)).join(eol), changed };
}

/** Folds a content line at 75 octets (RFC 5545 §3.1). */
export function fold(line, eol = "\r\n") {
  if (Buffer.byteLength(line) <= 75) return line;
  const chunks = [];
  let current = "";
  for (const ch of line) {
    if (Buffer.byteLength(current + ch) > (chunks.length ? 74 : 75)) {
      chunks.push(current);
      current = "";
    }
    current += ch;
  }
  chunks.push(current);
  return chunks.join(`${eol} `);
}
