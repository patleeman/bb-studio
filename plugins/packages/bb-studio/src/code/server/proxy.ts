// Loopback HTTP + WebSocket reverse proxy for remote embedded VS Code.
//
// Each workspace's code-server binds to 127.0.0.1:0. When BB is reached from
// another computer (e.g. over a reverse proxy or Tailscale Serve), a reverse
// proxy forwards a public path prefix (default `/_studio-code`) to this local
// listener, which routes `/<workspaceId>/...` (and `/<proxyPath>/<workspaceId>/...`)
// to that workspace's running code-server port.
import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";
import type { Duplex } from "node:stream";

export const DEFAULT_PROXY_PATH = "/_studio-code";

export interface ProxyConfig {
  port: number;
  path: string;
}

export type ProxyTarget =
  | { status: "ok"; port: number }
  | { status: "not_found" }
  | { status: "unavailable" };

export interface ParsedProxyRequest {
  workspaceId: string;
  targetPath: string;
}

const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;

/** Normalizes a proxy path prefix like `"/_studio-code/"` to `"/_studio-code"`; null if invalid. */
export function normalizeProxyPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/")
    || trimmed.startsWith("//")
    || /\/{2,}/.test(trimmed)
    || /[\x00-\x1f\x7f\s?#]/.test(trimmed)
    || trimmed.includes("..")
  ) return null;
  const clean = trimmed.replace(/\/+$/, "");
  return clean.length > 0 ? clean : null;
}

function parsePort(raw: unknown): number | null {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
}

/**
 * Reads proxy configuration from environment (`BB_STUDIO_CODE_PROXY_PORT`,
 * `BB_STUDIO_CODE_PROXY_PATH`) or the first existing `proxy.json` file.
 * Returns null when the proxy is not configured.
 */
export function readProxyConfig(options: {
  configPaths: string[];
  env?: NodeJS.ProcessEnv;
  log?: { warn(message: string): void };
}): ProxyConfig | null {
  const env = options.env ?? process.env;
  const envPort = env.BB_STUDIO_CODE_PROXY_PORT?.trim();
  const envPath = env.BB_STUDIO_CODE_PROXY_PATH?.trim();

  if (envPort) {
    const port = parsePort(envPort);
    if (!port) {
      options.log?.warn(`studio-code proxy: ignoring invalid BB_STUDIO_CODE_PROXY_PORT=${JSON.stringify(envPort)}`);
      return null;
    }
    const path = envPath ? normalizeProxyPath(envPath) : DEFAULT_PROXY_PATH;
    if (!path) {
      options.log?.warn(`studio-code proxy: ignoring invalid BB_STUDIO_CODE_PROXY_PATH=${JSON.stringify(envPath)}`);
      return null;
    }
    return { port, path };
  }

  for (const file of options.configPaths) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      options.log?.warn(`studio-code proxy: couldn't read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`);
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as { port?: unknown; path?: unknown };
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        options.log?.warn(`studio-code proxy: ${file} must contain a JSON object`);
        continue;
      }
      const port = parsePort(parsed.port);
      if (!port) {
        options.log?.warn(`studio-code proxy: invalid port in ${file}`);
        continue;
      }
      const rawPath = envPath || (parsed.path !== undefined ? parsed.path : DEFAULT_PROXY_PATH);
      const path = normalizeProxyPath(rawPath);
      if (!path) {
        options.log?.warn(`studio-code proxy: invalid path in ${file}`);
        continue;
      }
      return { port, path };
    } catch (cause) {
      options.log?.warn(`studio-code proxy: couldn't parse ${file}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  return null;
}

/**
 * Extracts `<workspaceId>` and the stripped target path (preserving query string)
 * from either `/<proxyPath>/<workspaceId>/...` or `/<workspaceId>/...`.
 */
export function parseProxyRequest(rawUrl: string, proxyPath: string): ParsedProxyRequest | null {
  if (/[\r\n]/.test(rawUrl)) return null;
  const q = rawUrl.indexOf("?");
  const pathname = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  const search = q >= 0 ? rawUrl.slice(q) : "";
  if (!pathname.startsWith("/")) return null;

  let rest: string;
  if (pathname === proxyPath) return null;
  if (pathname.startsWith(`${proxyPath}/`)) rest = pathname.slice(proxyPath.length);
  else rest = pathname;

  const slash = rest.indexOf("/", 1);
  const rawId = slash >= 0 ? rest.slice(1, slash) : rest.slice(1);
  if (!rawId) return null;

  let workspaceId: string;
  try {
    workspaceId = decodeURIComponent(rawId);
  } catch {
    return null;
  }
  if (!WORKSPACE_ID_RE.test(workspaceId)) return null;

  const subpath = slash >= 0 ? rest.slice(slash) : "/";
  return { workspaceId, targetPath: `${subpath}${search}` };
}

/** Rewrites absolute `Location` redirects to stay under `<proxyPath>/<workspaceId>`. */
export function rewriteLocation(location: string, publicPrefix: string, targetPort: number): string {
  if (location.startsWith("/") && !location.startsWith("//")) {
    if (location === publicPrefix || location.startsWith(`${publicPrefix}/`)) return location;
    return `${publicPrefix}${location}`;
  }
  const loopbackOrigin = `http://127.0.0.1:${targetPort}`;
  if (location === loopbackOrigin) return `${publicPrefix}/`;
  if (location.startsWith(`${loopbackOrigin}/`)) {
    return `${publicPrefix}${location.slice(loopbackOrigin.length)}`;
  }
  if (location.startsWith(`${loopbackOrigin}?`)) {
    return `${publicPrefix}/${location.slice(loopbackOrigin.length)}`;
  }
  return location;
}

/** Scopes root `Path=/` cookies to `Path=${publicPrefix}` so workspace cookies stay isolated. */
export function rewriteSetCookie(cookie: string, publicPrefix: string): string {
  return cookie.replace(/(;\s*path=)\/(?=\s*(?:;|$))/gi, `$1${publicPrefix}`);
}

function rewriteReferer(referer: string, publicPrefix: string, workspaceId: string, targetPort: number): string {
  const targetOrigin = `http://127.0.0.1:${targetPort}`;
  try {
    const parsed = new URL(referer);
    const idPrefix = `/${encodeURIComponent(workspaceId)}`;
    let path = parsed.pathname;
    if (path === publicPrefix) path = "/";
    else if (path.startsWith(`${publicPrefix}/`)) path = path.slice(publicPrefix.length);
    else if (path === idPrefix) path = "/";
    else if (path.startsWith(`${idPrefix}/`)) path = path.slice(idPrefix.length);
    return `${targetOrigin}${path}${parsed.search}`;
  } catch {
    return `${targetOrigin}/`;
  }
}

const STRIPPED_FORWARDED_HEADERS = new Set([
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-for",
  "forwarded",
]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function connectionHeaderNames(connection: string | string[] | undefined): Set<string> {
  const names = new Set<string>();
  const values = Array.isArray(connection) ? connection : connection ? [connection] : [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const name = part.trim().toLowerCase();
      if (name) names.add(name);
    }
  }
  return names;
}

function buildForwardHeaders(
  incoming: IncomingMessage["headers"],
  publicPrefix: string,
  workspaceId: string,
  targetPort: number,
): http.OutgoingHttpHeaders {
  const extraHop = connectionHeaderNames(incoming.connection);
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIPPED_FORWARDED_HEADERS.has(lower) || HOP_BY_HOP_HEADERS.has(lower) || extraHop.has(lower)) continue;
    if (lower === "host") continue;
    if (lower === "origin") {
      headers.origin = `http://127.0.0.1:${targetPort}`;
      continue;
    }
    if (lower === "referer" && typeof value === "string") {
      headers.referer = rewriteReferer(value, publicPrefix, workspaceId, targetPort);
      continue;
    }
    headers[key] = value;
  }
  headers.host = `127.0.0.1:${targetPort}`;
  return headers;
}

function buildUpgradeRequestHead(req: IncomingMessage, targetPath: string, targetPort: number): string {
  const lines = [`${req.method ?? "GET"} ${targetPath} HTTP/${req.httpVersion || "1.1"}`];
  let hadOrigin = false;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!;
    const value = req.rawHeaders[i + 1] ?? "";
    const lower = name.toLowerCase();
    if (lower === "host" || STRIPPED_FORWARDED_HEADERS.has(lower)) continue;
    if (lower === "origin") {
      hadOrigin = true;
      continue;
    }
    lines.push(`${name}: ${value}`);
  }
  lines.push(`Host: 127.0.0.1:${targetPort}`);
  if (hadOrigin) lines.push(`Origin: http://127.0.0.1:${targetPort}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

export interface CodeProxy {
  /** Configured public path prefix (e.g. `"/_studio-code"`), or null if the listener failed to bind. */
  readonly path: string | null;
  /** Resolves to the bound loopback port once listening. */
  readonly ready: Promise<number>;
  /** Stops the HTTP server and destroys all active connections. */
  dispose(): Promise<void>;
}

/**
 * Starts a loopback HTTP + WebSocket reverse proxy on `127.0.0.1:<port>`
 * forwarding requests for `<workspaceId>` to its running code-server port.
 */
export function createCodeProxy(options: {
  port: number;
  path: string;
  resolve(workspaceId: string): ProxyTarget;
  log?: { info(message: string): void; warn(message: string): void };
}): CodeProxy {
  const proxyPath = normalizeProxyPath(options.path) ?? DEFAULT_PROXY_PATH;
  const sockets = new Set<Socket | Duplex>();
  let listening = false;
  let failed = false;
  let disposed = false;

  const track = (socket: Socket | Duplex) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  const handleHttp = (req: IncomingMessage, res: ServerResponse) => {
    const parsed = parseProxyRequest(req.url ?? "/", proxyPath);
    if (!parsed) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Workspace not found.");
      return;
    }

    const target = options.resolve(parsed.workspaceId);
    if (target.status === "not_found") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Workspace not found.");
      return;
    }
    if (target.status === "unavailable") {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("VS Code is not running for this workspace.");
      return;
    }

    const publicPrefix = `${proxyPath}/${encodeURIComponent(parsed.workspaceId)}`;
    const headers = buildForwardHeaders(req.headers, publicPrefix, parsed.workspaceId, target.port);

    const proxyReq = http.request(
      {
        host: "127.0.0.1",
        port: target.port,
        method: req.method,
        path: parsed.targetPath,
        headers,
      },
      (proxyRes) => {
        proxyRes.on("error", () => {
          if (!res.destroyed) res.destroy();
        });
        const extraHop = connectionHeaderNames(proxyRes.headers.connection);
        const resHeaders: http.OutgoingHttpHeaders = {};
        for (const [key, value] of Object.entries(proxyRes.headers)) {
          if (value === undefined) continue;
          const lower = key.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower) || extraHop.has(lower)) continue;
          if (lower === "location" && typeof value === "string") {
            resHeaders[key] = rewriteLocation(value, publicPrefix, target.port);
          } else if (lower === "set-cookie") {
            resHeaders[key] = Array.isArray(value)
              ? value.map((cookie) => rewriteSetCookie(cookie, publicPrefix))
              : rewriteSetCookie(value, publicPrefix);
          } else {
            resHeaders[key] = value;
          }
        }
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.statusMessage, resHeaders);
        proxyRes.pipe(res);
      },
    );

    proxyReq.on("error", (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end(`VS Code proxy error: ${error.message}`);
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    req.on("error", () => {
      proxyReq.destroy();
    });

    res.on("close", () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    req.pipe(proxyReq);
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let upstream: Socket | null = null;
    const cleanup = () => {
      if (!socket.destroyed) socket.destroy();
      if (upstream && !upstream.destroyed) upstream.destroy();
    };
    socket.on("error", cleanup);
    socket.on("close", cleanup);
    track(socket);

    const rejectUpgrade = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => {
        if (!socket.destroyed) socket.destroy();
      });
    };

    const parsed = parseProxyRequest(req.url ?? "/", proxyPath);
    if (!parsed) {
      rejectUpgrade("404 Not Found");
      return;
    }

    const target = options.resolve(parsed.workspaceId);
    if (target.status === "not_found") {
      rejectUpgrade("404 Not Found");
      return;
    }
    if (target.status === "unavailable") {
      rejectUpgrade("503 Service Unavailable");
      return;
    }

    upstream = net.connect(target.port, "127.0.0.1");
    track(upstream);
    upstream.on("error", cleanup);
    upstream.on("close", cleanup);

    const requestHead = buildUpgradeRequestHead(req, parsed.targetPath, target.port);
    upstream.write(requestHead);
    if (head.length > 0) upstream.write(head);

    upstream.pipe(socket);
    socket.pipe(upstream);
  };

  const server = http.createServer(handleHttp);
  server.on("connection", (socket) => track(socket));
  server.on("upgrade", handleUpgrade);

  const ready = new Promise<number>((resolve, reject) => {
    let settled = false;
    server.once("listening", () => {
      listening = true;
      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : options.port;
      options.log?.info(`studio-code proxy listening on 127.0.0.1:${boundPort} (path ${proxyPath})`);
      if (!settled) {
        settled = true;
        resolve(boundPort);
      }
    });
    server.on("error", (error) => {
      failed = true;
      listening = false;
      options.log?.warn(`studio-code proxy failed on 127.0.0.1:${options.port}: ${error.message}`);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
  // Prevent unhandled rejection when callers don't await `ready` (e.g. plugin startup).
  void ready.catch(() => {});

  server.listen(options.port, "127.0.0.1");

  let closing: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (closing) return closing;
    disposed = true;
    listening = false;
    closing = new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
    return closing;
  };

  return {
    get path() {
      return listening && !failed && !disposed ? proxyPath : null;
    },
    ready,
    dispose,
  };
}
