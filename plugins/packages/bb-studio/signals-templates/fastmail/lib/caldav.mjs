// A minimal CalDAV client (RFC 4791, sync-collection from RFC 6578) for Fastmail's calendars.
import { HttpError, refuseRedirect, sameOrigin, trustedEndpoint } from "./util.mjs";

const xmlUnescape = (s) =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
const xmlEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const tagRe = (name, flags = "") =>
  new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}\\s*>)`, flags);

/** The text inside the first <ns:name> in a block (unescaped), "" for an empty tag, or null. */
export function tag(block, name) {
  const m = block.match(tagRe(name));
  return m ? xmlUnescape(m[1] ?? "").trim() : null;
}

/** Each <response> of a multistatus: {href, status, block}. `status` is the response-level status or null. */
export function responses(xml) {
  const out = [];
  for (const m of xml.matchAll(tagRe("response", "g"))) {
    const block = m[1] ?? "";
    const withoutPropstat = block.replace(tagRe("propstat", "g"), "");
    const status = tag(withoutPropstat, "status");
    out.push({ href: tag(block, "href"), status: status ? Number(status.split(" ")[1]) : null, block });
  }
  return out;
}

const D = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"';
const utcStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export class CalDav {
  /** @param {{base: string, username: string, password: string, fetch?: typeof fetch}} opts */
  constructor({ base, username, password, fetch: f = globalThis.fetch }) {
    this.base = trustedEndpoint(base, "the CalDAV URL").origin;
    this.username = username;
    this.auth = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
    this.fetch = f;
  }

  get home() {
    return `${this.base}/dav/calendars/user/${this.username.replace(/[^\w@.+-]/g, encodeURIComponent)}/`;
  }

  /** Whether an href resolves to the CalDAV origin. */
  onOrigin(href) {
    try {
      this.url(href);
      return true;
    } catch {
      return false;
    }
  }

  /** An href (from settings, a server's XML or an event) as a URL on the CalDAV origin only. */
  url(href) {
    return sameOrigin(href, this.base + "/", "a CalDAV href").toString();
  }

  async request(method, url, { body, headers = {}, ok = [200, 201, 204, 207] } = {}) {
    const res = await this.fetch(this.url(url), {
      method,
      redirect: "manual",
      headers: { ...this.auth, ...(body ? { "Content-Type": 'application/xml; charset="utf-8"' } : {}), ...headers },
      body,
      signal: AbortSignal.timeout(60_000),
    });
    refuseRedirect(res, `CalDAV ${method}`);
    const text = await res.text();
    if (!ok.includes(res.status)) {
      const err = new HttpError(res.status, `CalDAV ${method}`);
      err.body = text.slice(0, 2000);
      throw err;
    }
    return { status: res.status, text, etag: res.headers.get("etag") };
  }

  /** The event calendars in the home: [{href, name, syncToken, ctag}]. */
  async calendars() {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind ${D}><d:prop><d:resourcetype/><d:displayname/>` +
      `<c:supported-calendar-component-set/><d:sync-token/><cs:getctag/></d:prop></d:propfind>`;
    const { text } = await this.request("PROPFIND", this.home, { body, headers: { Depth: "1" } });
    return responses(text)
      .filter((r) => /<(?:[\w-]+:)?calendar[\s/>]/.test(r.block.match(tagRe("resourcetype"))?.[0] ?? ""))
      .filter((r) => {
        const comps = r.block.match(tagRe("supported-calendar-component-set"))?.[0];
        return !comps || /name="VEVENT"/i.test(comps);
      })
      .map((r) => ({ href: r.href, name: tag(r.block, "displayname") || r.href, syncToken: tag(r.block, "sync-token"), ctag: tag(r.block, "getctag") }));
  }

  /**
   * Changes since a sync token (empty: everything). Returns {changed: [{href, etag}], removed: [href],
   * refused: [href], token}; `refused`: hrefs off the CalDAV origin, never requested.
   * An expired token throws with `.invalidToken` set.
   */
  async sync(calHref, token) {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:sync-collection ${D}><d:sync-token>${xmlEscape(token || "")}</d:sync-token>` +
      `<d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
    let text;
    try {
      ({ text } = await this.request("REPORT", this.url(calHref), { body, headers: { Depth: "1" } }));
    } catch (err) {
      if ((err.status === 403 || err.status === 409 || err.status === 400) && /valid-sync-token/.test(err.body ?? "")) err.invalidToken = true;
      throw err;
    }
    const changed = [];
    const removed = [];
    const refused = [];
    for (const r of responses(text)) {
      if (!r.href || r.href.replace(/\/$/, "") === new URL(this.url(calHref)).pathname.replace(/\/$/, "")) continue;
      if (!this.onOrigin(r.href)) {
        refused.push(r.href);
        continue;
      }
      if (r.status === 404) removed.push(r.href);
      else changed.push({ href: r.href, etag: tag(r.block, "getetag") });
    }
    return { changed, removed, refused, token: tag(text.replace(tagRe("response", "g"), ""), "sync-token") ?? token };
  }

  /** The calendar data of some objects: [{href, etag, data}]. */
  async multiget(calHref, hrefs) {
    if (!hrefs.length) return [];
    const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-multiget ${D}><d:prop><d:getetag/><c:calendar-data/></d:prop>` +
      hrefs.map((h) => `<d:href>${xmlEscape(h)}</d:href>`).join("") + `</c:calendar-multiget>`;
    const { text } = await this.request("REPORT", this.url(calHref), { body, headers: { Depth: "1" } });
    return responses(text)
      .map((r) => ({ href: r.href, etag: tag(r.block, "getetag"), data: tag(r.block, "calendar-data") }))
      .filter((r) => r.data && this.onOrigin(r.href));
  }

  /** Events overlapping [startMs, endMs), recurring ones expanded to instances by the server. */
  async range(calHref, startMs, endMs) {
    const [s, e] = [utcStamp(startMs), utcStamp(endMs)];
    const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query ${D}><d:prop><d:getetag/>` +
      `<c:calendar-data><c:expand start="${s}" end="${e}"/></c:calendar-data></d:prop>` +
      `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${s}" end="${e}"/>` +
      `</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const { text } = await this.request("REPORT", this.url(calHref), { body, headers: { Depth: "1" } });
    return responses(text).map((r) => ({ href: r.href, etag: tag(r.block, "getetag"), data: tag(r.block, "calendar-data") })).filter((r) => r.data && this.onOrigin(r.href));
  }

  /** The objects in a calendar holding an event with this UID: [{href, etag, data}]. */
  async byUid(calHref, uid) {
    const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query ${D}><d:prop><d:getetag/><c:calendar-data/></d:prop>` +
      `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:prop-filter name="UID">` +
      `<c:text-match collation="i;octet">${xmlEscape(uid)}</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const { text } = await this.request("REPORT", this.url(calHref), { body, headers: { Depth: "1" } });
    return responses(text).map((r) => ({ href: r.href, etag: tag(r.block, "getetag"), data: tag(r.block, "calendar-data") })).filter((r) => r.data && this.onOrigin(r.href));
  }

  async get(href) {
    const { text, etag } = await this.request("GET", this.url(href), { ok: [200] });
    return { data: text, etag };
  }

  /** Writes an object; with `etag`, only if it hasn't changed since (412 otherwise). */
  async put(href, data, etag) {
    const headers = { "Content-Type": "text/calendar; charset=utf-8", ...(etag ? { "If-Match": etag } : { "If-None-Match": "*" }) };
    const res = await this.fetch(this.url(href), { method: "PUT", redirect: "manual", headers: { ...this.auth, ...headers }, body: data, signal: AbortSignal.timeout(60_000) });
    refuseRedirect(res, "CalDAV PUT");
    await res.text();
    if (![200, 201, 204].includes(res.status)) throw new HttpError(res.status, "CalDAV PUT");
    return { status: res.status, etag: res.headers.get("etag") };
  }

  async delete(href, etag) {
    return this.request("DELETE", this.url(href), { headers: etag ? { "If-Match": etag } : {}, ok: [200, 204] });
  }
}
