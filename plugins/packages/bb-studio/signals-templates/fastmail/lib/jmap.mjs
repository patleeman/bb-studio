// A minimal JMAP client (RFC 8620/8621) and an EventSource reader for its push stream.
import { HttpError, refuseRedirect, sameOrigin, trustedEndpoint } from "./util.mjs";

export const USING_MAIL = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
export const SUBMISSION = "urn:ietf:params:jmap:submission";
export const USING_SUBMISSION = [...USING_MAIL, SUBMISSION];

export class Jmap {
  /**
   * @param {{sessionUrl: string, token: string, fetch?: typeof fetch, timeoutMs?: number}} opts
   * `timeoutMs`: each session and API request's limit (the push stream has its own idle limit).
   */
  constructor({ sessionUrl, token, fetch: f = globalThis.fetch, timeoutMs = 60_000 }) {
    this.sessionUrl = trustedEndpoint(sessionUrl, "the JMAP session URL").toString();
    this.auth = { Authorization: `Bearer ${token}` };
    this.fetch = f;
    this.timeoutMs = timeoutMs;
    this.session = null;
  }

  async connect() {
    const res = await this.fetch(this.sessionUrl, { headers: this.auth, redirect: "manual", signal: AbortSignal.timeout(Math.min(this.timeoutMs, 30_000)) });
    refuseRedirect(res, "the JMAP session");
    if (!res.ok) throw new HttpError(res.status, "JMAP session");
    const session = await res.json();
    // The token only ever goes to the session's own origin or an https fastmail.com host.
    for (const key of ["apiUrl", "eventSourceUrl", "downloadUrl", "uploadUrl"]) {
      const optional = key === "downloadUrl" || key === "uploadUrl";
      if (optional && session[key] == null) continue;
      if (typeof session[key] !== "string") throw new Error(`the JMAP session has no ${key}`);
      sameOrigin(session[key], this.sessionUrl, `the session's ${key}`, { fastmailOk: true });
    }
    this.session = session;
    this.accountId = this.session.primaryAccounts?.["urn:ietf:params:jmap:mail"];
    if (!this.accountId) throw new Error("the JMAP session has no mail account (does the token have the Email scope?)");
    return this.session;
  }

  get username() {
    return this.session?.username ?? "";
  }

  /** Runs method calls; returns the responses as [name, args, tag]. A method-level error stays in the list. */
  async call(methodCalls, using = USING_MAIL) {
    const res = await this.fetch(this.session.apiUrl, {
      method: "POST",
      redirect: "manual",
      headers: { ...this.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ using, methodCalls }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    refuseRedirect(res, "the JMAP API");
    if (!res.ok) throw new HttpError(res.status, "JMAP API");
    return (await res.json()).methodResponses;
  }

  /** One call; throws on a method error (with its JMAP type kept as `.type`). */
  async one(name, args, using) {
    const [[resName, result]] = await this.call([[name, { accountId: this.accountId, ...args }, "0"]], using);
    if (resName === "error") {
      throw jmapError(name, result);
    }
    return result;
  }

  /** The server's maxObjectsInGet (RFC 8620 §2), or `fallback` when the session doesn't say. */
  get maxObjectsInGet() {
    const n = this.session?.capabilities?.["urn:ietf:params:jmap:core"]?.maxObjectsInGet;
    return Number.isInteger(n) && n > 0 ? n : 500;
  }

  /**
   * A <type>/get for any number of ids, in batches of at most `batch` and the server's
   * maxObjectsInGet. `extra`: more arguments (Email/get's fetchTextBodyValues).
   */
  async getAll(type, ids, properties, batch = 500, extra = {}) {
    const size = Math.max(1, Math.min(batch, this.maxObjectsInGet));
    const list = [];
    for (let i = 0; i < ids.length; i += size) {
      const res = await this.one(`${type}/get`, { ids: ids.slice(i, i + size), ...(properties ? { properties } : {}), ...extra });
      list.push(...res.list);
    }
    return list;
  }

  /** The push URL with its template variables filled in (RFC 8620 §7.3). */
  eventSourceUrl({ types = "*", ping = 30 } = {}) {
    return this.session.eventSourceUrl
      .replace("{types}", encodeURIComponent(types))
      .replace("{closeafter}", "no")
      .replace("{ping}", String(ping));
  }

  /**
   * Opens the EventSource and calls onEvent({event, data}) for each server-sent event.
   * Resolves when the stream ends; rejects on HTTP errors or when nothing (not even a ping)
   * arrives for `idleMs`.
   */
  async listen({ types, ping = 30, idleMs = 100_000, onEvent, onOpen, signal }) {
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    signal?.addEventListener("abort", abort);
    let idle;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(new Error(`push stream idle for ${idleMs / 1000}s`)), idleMs);
    };
    try {
      touch();
      const res = await this.fetch(this.eventSourceUrl({ types, ping }), {
        headers: { ...this.auth, Accept: "text/event-stream" },
        redirect: "manual",
        signal: ctrl.signal,
      });
      refuseRedirect(res, "the JMAP EventSource");
      if (!res.ok) throw new HttpError(res.status, "JMAP EventSource");
      onOpen?.();
      const parser = sseParser(onEvent);
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        touch();
        parser(decoder.decode(chunk, { stream: true }));
      }
    } catch (err) {
      if (ctrl.signal.reason instanceof Error) throw ctrl.signal.reason;
      throw err;
    } finally {
      clearTimeout(idle);
      signal?.removeEventListener("abort", abort);
    }
  }
}

/**
 * A JMAP method error as an Error with `.type`. The message holds the type, the description and
 * the names of the bad arguments (Fastmail lists them in a non-standard `arguments` field); those
 * are argument names, never mail content.
 */
export function jmapError(method, result) {
  const short = (v) => String(v).replace(/[\u0000-\u001f]/g, " ").slice(0, 200);
  const named = [result.arguments, result.properties].find(Array.isArray) ?? [];
  const parts = [short(result.type ?? "unknown error")];
  if (result.description) parts.push(`(${short(result.description)})`);
  if (named.length) parts.push(`[${named.slice(0, 10).map(short).join(", ")}]`);
  const err = new Error(`${method}: ${parts.join(" ")}`);
  err.type = result.type;
  return err;
}

/** A text/event-stream parser: feed it text chunks; it calls onEvent({event, data, id}) per event. */
export function sseParser(onEvent) {
  let buffer = "";
  let event = "";
  let data = [];
  let id;
  return (text) => {
    buffer += text;
    let nl;
    while ((nl = buffer.search(/\r\n|\r|\n/)) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + (buffer.startsWith("\r\n", nl) ? 2 : 1));
      if (line === "") {
        if (data.length) onEvent({ event: event || "message", data: data.join("\n"), id });
        event = "";
        data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
      else if (field === "id") id = value;
    }
  };
}
