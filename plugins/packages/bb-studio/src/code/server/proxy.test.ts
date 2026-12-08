import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCodeProxy,
  DEFAULT_PROXY_PATH,
  normalizeProxyPath,
  parseProxyRequest,
  readProxyConfig,
  rewriteLocation,
  rewriteSetCookie,
  type CodeProxy,
} from "./proxy";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function startTargetServer(): Promise<{ port: number; server: http.Server }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = req.url ?? "/";
        if (url.startsWith("/redirect-abs")) {
          res.writeHead(302, { location: "/login?next=%2F" });
          res.end();
          return;
        }
        if (url.startsWith("/redirect-rel")) {
          res.writeHead(302, { location: "./?workspace=%2Frepo" });
          res.end();
          return;
        }
        if (url.startsWith("/cookies")) {
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": ["a=1; Path=/; HttpOnly", "b=2; path=/; SameSite=Lax", "c=3; Path=/custom"],
          });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          method: req.method,
          url,
          body,
          headers: req.headers,
        }));
      });
    });

    server.on("upgrade", (req, socket, head) => {
      const echoHeaders = [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `X-Seen-Url: ${req.url ?? ""}`,
        `X-Seen-Host: ${req.headers.host ?? ""}`,
        `X-Seen-Origin: ${req.headers.origin ?? ""}`,
        `X-Seen-Fwd-Host: ${req.headers["x-forwarded-host"] ?? ""}`,
        "",
        "",
      ].join("\r\n");
      socket.write(echoHeaders);
      if (head.length > 0) socket.write(head);
      socket.on("data", (chunk) => socket.write(chunk));
      socket.on("end", () => socket.end());
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      cleanups.push(() => new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }));
      resolve({ port, server });
    });
  });
}

function rawHttpRequest(port: number, path: string, options: {
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string;
} = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function rawUpgrade(port: number, rawRequest: string, sendAfter101?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let received = "";
    let sentFollowup = false;
    socket.on("connect", () => {
      socket.write(rawRequest);
    });
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (sendAfter101 && !sentFollowup && received.includes("\r\n\r\n")) {
        sentFollowup = true;
        socket.write(sendAfter101);
      } else if (sendAfter101 && sentFollowup && received.endsWith(sendAfter101)) {
        socket.end();
      }
    });
    socket.on("end", () => resolve(received));
    socket.on("close", () => resolve(received));
    socket.on("error", reject);
  });
}

describe("proxy config and path parsing", () => {
  it("reads config from env vars or proxy.json fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-code-proxy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "proxy.json");

    expect(readProxyConfig({ configPaths: [file], env: {} })).toBeNull();

    writeFileSync(file, JSON.stringify({ port: 38987, path: "/_studio-code/" }));
    expect(readProxyConfig({ configPaths: [file], env: {} })).toEqual({ port: 38987, path: "/_studio-code" });

    expect(readProxyConfig({
      configPaths: [file],
      env: { BB_STUDIO_CODE_PROXY_PORT: "39001" },
    })).toEqual({ port: 39001, path: DEFAULT_PROXY_PATH });

    expect(readProxyConfig({
      configPaths: [file],
      env: { BB_STUDIO_CODE_PROXY_PORT: "39001", BB_STUDIO_CODE_PROXY_PATH: "/custom-code/" },
    })).toEqual({ port: 39001, path: "/custom-code" });
  });

  it("warns and ignores invalid config values", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-code-proxy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "proxy.json");
    const warn = vi.fn();

    writeFileSync(file, "{not-json");
    expect(readProxyConfig({ configPaths: [file], env: {}, log: { warn } })).toBeNull();
    expect(warn).toHaveBeenCalled();

    expect(readProxyConfig({ configPaths: [], env: { BB_STUDIO_CODE_PROXY_PORT: "99999" }, log: { warn } })).toBeNull();
  });

  it("parses both prefixed and stripped paths and rewrites absolute redirects", () => {
    expect(parseProxyRequest("/_studio-code/cws_1/?workspace=%2Frepo", "/_studio-code")).toEqual({
      workspaceId: "cws_1",
      targetPath: "/?workspace=%2Frepo",
    });
    expect(parseProxyRequest("/cws_1/static/app.js?v=2", "/_studio-code")).toEqual({
      workspaceId: "cws_1",
      targetPath: "/static/app.js?v=2",
    });
    expect(parseProxyRequest("/_studio-code/cws_1", "/_studio-code")).toEqual({
      workspaceId: "cws_1",
      targetPath: "/",
    });
    expect(parseProxyRequest("/_studio-code", "/_studio-code")).toBeNull();
    expect(parseProxyRequest("/../etc/passwd", "/_studio-code")).toBeNull();
    expect(parseProxyRequest("/%2e%2e/etc/passwd", "/_studio-code")).toBeNull();
    expect(parseProxyRequest("/_studio-code/%2e%2e/foo", "/_studio-code")).toBeNull();
    expect(parseProxyRequest("/_studio-code/cws%2f1/", "/_studio-code")).toBeNull();
    expect(parseProxyRequest("/_studio-code/cws_1/\r\nX-Injected: 1", "/_studio-code")).toBeNull();

    expect(normalizeProxyPath("/")).toBeNull();
    expect(normalizeProxyPath("//evil.test")).toBeNull();
    expect(normalizeProxyPath("/a//b")).toBeNull();
    expect(normalizeProxyPath("/_studio-code\x00")).toBeNull();
    expect(normalizeProxyPath("/_studio-code/")).toBe("/_studio-code");

    expect(rewriteLocation("/login", "/_studio-code/cws_1", 4100)).toBe("/_studio-code/cws_1/login");
    expect(rewriteLocation("/?workspace=x", "/_studio-code/cws_1", 4100)).toBe("/_studio-code/cws_1/?workspace=x");
    expect(rewriteLocation("./?workspace=x", "/_studio-code/cws_1", 4100)).toBe("./?workspace=x");
    expect(rewriteLocation("http://127.0.0.1:4100", "/_studio-code/cws_1", 4100)).toBe("/_studio-code/cws_1/");
    expect(rewriteLocation("http://127.0.0.1:4100?workspace=x", "/_studio-code/cws_1", 4100)).toBe("/_studio-code/cws_1/?workspace=x");
    expect(rewriteLocation("http://127.0.0.1:4100/login", "/_studio-code/cws_1", 4100)).toBe("/_studio-code/cws_1/login");
    expect(rewriteLocation("https://example.test/other", "/_studio-code/cws_1", 4100)).toBe("https://example.test/other");

    expect(rewriteSetCookie("sid=1; Path=/; HttpOnly", "/_studio-code/cws_1")).toBe("sid=1; Path=/_studio-code/cws_1; HttpOnly");
    expect(rewriteSetCookie("sid=1; path=/", "/_studio-code/cws_1")).toBe("sid=1; path=/_studio-code/cws_1");
    expect(rewriteSetCookie("sid=1; Path=/other; HttpOnly", "/_studio-code/cws_1")).toBe("sid=1; Path=/other; HttpOnly");
  });
});

describe("loopback HTTP + WebSocket reverse proxy", () => {
  async function startProxy(targetPort: number): Promise<{ proxy: CodeProxy; port: number }> {
    const proxy = createCodeProxy({
      port: 0,
      path: "/_studio-code",
      resolve: (id) => {
        if (id === "cws_live") return { status: "ok", port: targetPort };
        if (id === "cws_stopped") return { status: "unavailable" };
        return { status: "not_found" };
      },
    });
    cleanups.push(() => proxy.dispose());
    const port = await proxy.ready;
    return { proxy, port };
  }

  it("forwards GET and POST on both prefixed and stripped paths with rewritten headers", async () => {
    const target = await startTargetServer();
    const { port } = await startProxy(target.port);

    const getRes = await rawHttpRequest(port, "/_studio-code/cws_live/?workspace=%2Frepo&tab=1", {
      headers: {
        origin: "https://remote.example.test",
        referer: "https://remote.example.test/_studio-code/cws_live/login?to=.%2F",
        "x-forwarded-host": "remote.example.test",
        "x-forwarded-proto": "https",
        connection: "keep-alive, x-hop-secret",
        "x-hop-secret": "drop-me",
        "keep-alive": "timeout=5",
      },
    });
    expect(getRes.status).toBe(200);
    const getData = JSON.parse(getRes.body) as { method: string; url: string; headers: Record<string, string> };
    expect(getData.method).toBe("GET");
    expect(getData.url).toBe("/?workspace=%2Frepo&tab=1");
    expect(getData.headers.host).toBe(`127.0.0.1:${target.port}`);
    expect(getData.headers.origin).toBe(`http://127.0.0.1:${target.port}`);
    expect(getData.headers.referer).toBe(`http://127.0.0.1:${target.port}/login?to=.%2F`);
    expect(getData.headers["x-forwarded-host"]).toBeUndefined();
    expect(getData.headers["x-forwarded-proto"]).toBeUndefined();
    expect(getData.headers["x-hop-secret"]).toBeUndefined();
    expect(getData.headers["keep-alive"]).toBeUndefined();

    const postRes = await rawHttpRequest(port, "/cws_live/login?to=.%2F%3Fworkspace%3Dx", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=secret",
    });
    expect(postRes.status).toBe(200);
    const postData = JSON.parse(postRes.body) as { method: string; url: string; body: string };
    expect(postData).toMatchObject({
      method: "POST",
      url: "/login?to=.%2F%3Fworkspace%3Dx",
      body: "password=secret",
    });
  });

  it("rewrites absolute Location redirects, keeps relative redirects, and preserves multiple Set-Cookie headers", async () => {
    const target = await startTargetServer();
    const { port } = await startProxy(target.port);

    const abs = await rawHttpRequest(port, "/cws_live/redirect-abs");
    expect(abs.status).toBe(302);
    expect(abs.headers.location).toBe("/_studio-code/cws_live/login?next=%2F");

    const rel = await rawHttpRequest(port, "/_studio-code/cws_live/redirect-rel");
    expect(rel.status).toBe(302);
    expect(rel.headers.location).toBe("./?workspace=%2Frepo");

    const cookies = await rawHttpRequest(port, "/_studio-code/cws_live/cookies");
    expect(cookies.status).toBe(200);
    expect(cookies.headers["set-cookie"]).toEqual([
      "a=1; Path=/_studio-code/cws_live; HttpOnly",
      "b=2; path=/_studio-code/cws_live; SameSite=Lax",
      "c=3; Path=/custom",
    ]);
  });

  it("returns 404 for unknown/invalid workspaces and 503 for stopped workspaces", async () => {
    const target = await startTargetServer();
    const { port } = await startProxy(target.port);

    expect((await rawHttpRequest(port, "/_studio-code/cws_missing/")).status).toBe(404);
    expect((await rawHttpRequest(port, "/_studio-code")).status).toBe(404);
    expect((await rawHttpRequest(port, "/cws_stopped/")).status).toBe(503);
  });

  it("tunnels WebSocket upgrades bidirectionally and rejects stopped/unknown workspaces", async () => {
    const target = await startTargetServer();
    const { port } = await startProxy(target.port);

    const upgradeReq = [
      "GET /_studio-code/cws_live/stable-abc?reconnectionToken=1 HTTP/1.1",
      `Host: remote.example.test`,
      "Origin: https://remote.example.test",
      "X-Forwarded-Host: remote.example.test",
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n");

    const tunnelResponse = await rawUpgrade(port, upgradeReq, "hello-ws");
    expect(tunnelResponse).toContain("HTTP/1.1 101 Switching Protocols");
    expect(tunnelResponse).toContain("X-Seen-Url: /stable-abc?reconnectionToken=1");
    expect(tunnelResponse).toContain(`X-Seen-Host: 127.0.0.1:${target.port}`);
    expect(tunnelResponse).toContain(`X-Seen-Origin: http://127.0.0.1:${target.port}`);
    expect(tunnelResponse).toContain("X-Seen-Fwd-Host: \r\n");
    expect(tunnelResponse).toContain("hello-ws");

    const stoppedReq = [
      "GET /cws_stopped/ws HTTP/1.1",
      "Host: remote.example.test",
      "Upgrade: websocket",
      "Connection: Upgrade",
      "",
      "",
    ].join("\r\n");
    expect(await rawUpgrade(port, stoppedReq)).toContain("HTTP/1.1 503 Service Unavailable");

    const missingReq = [
      "GET /cws_unknown/ws HTTP/1.1",
      "Host: remote.example.test",
      "Upgrade: websocket",
      "Connection: Upgrade",
      "",
      "",
    ].join("\r\n");
    expect(await rawUpgrade(port, missingReq)).toContain("HTTP/1.1 404 Not Found");
  });

  it("frees the listening port immediately on dispose so a reload can re-bind it", async () => {
    const target = await startTargetServer();
    const first = createCodeProxy({
      port: 0,
      path: "/_studio-code",
      resolve: () => ({ status: "ok", port: target.port }),
    });
    const boundPort = await first.ready;
    expect(first.path).toBe("/_studio-code");

    await first.dispose();
    expect(first.path).toBeNull();

    const second = createCodeProxy({
      port: boundPort,
      path: "/_studio-code",
      resolve: () => ({ status: "ok", port: target.port }),
    });
    cleanups.push(() => second.dispose());
    expect(await second.ready).toBe(boundPort);
  });

  it("leaves proxy.path null on EADDRINUSE bind failure without unhandled rejection", async () => {
    const blocker = await startTargetServer();
    const warn = vi.fn();
    const proxy = createCodeProxy({
      port: blocker.port,
      path: "/_studio-code",
      log: { info: () => {}, warn },
      resolve: () => ({ status: "not_found" }),
    });
    cleanups.push(() => proxy.dispose());
    expect(proxy.path).toBeNull();
    await expect(proxy.ready).rejects.toThrow();
    expect(proxy.path).toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});
