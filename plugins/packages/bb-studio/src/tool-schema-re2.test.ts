// Antigravity's executor validates every advertised MCP tool JSON Schema with
// Go's regexp (RE2), which has no lookaround, backreferences, possessive
// quantifiers, or atomic groups. One non-RE2 pattern in any tool schema breaks
// every turn for threads that load that tool.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import plugin from "../server";
import { healthSchemas } from "./kit/health";
import { rpcContract } from "./public-contract";
import { windowsContract } from "./windows/contract";

type Entry = string | { name: string; defer?: true; parameters?: unknown };
type Configure = (context: unknown) => { tools: Entry[]; skills: string[]; instructions: string };
type RegisteredTool = {
  name: string;
  inputSchema?: unknown;
  parameters?: { toJSONSchema?: (opts?: unknown) => unknown };
};

/**
 * Return a reason if `pattern` uses regex syntax that Go RE2 rejects
 * (lookaround, atomic groups, backreferences, possessive quantifiers),
 * or null if it is RE2-safe. Respects escapes and character classes `[...]`.
 */
export function nonRe2Reason(pattern: string): string | null {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return "dangling escape";
      if (!inClass) {
        if (next >= "1" && next <= "9") return `backreference \\${next}`;
        if (next === "k") return "named backreference \\k";
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      // A leading `]` or `^]` inside `[...]` is a literal character.
      if (pattern[i + 1] === "^") i++;
      if (pattern[i + 1] === "]") i++;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const a = pattern[i + 2];
      const b = pattern[i + 3];
      if (a === "=" || a === "!") return `lookahead (?${a}`;
      if (a === "<" && (b === "=" || b === "!")) return `lookbehind (?<${b}`;
      if (a === "<") return "JS named capture (?<name> (RE2 uses (?P<name>))";
      if (a === ">") return "atomic group (?>";
    }
    if ((ch === "*" || ch === "+" || ch === "?" || ch === "}") && pattern[i + 1] === "+") {
      return `possessive quantifier ${ch}+`;
    }
  }
  return null;
}

function collectPatterns(node: unknown, path: string, out: { path: string; pattern: string }[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) collectPatterns(node[i], `${path}[${i}]`, out);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "pattern" && typeof value === "string") {
      out.push({ path, pattern: value });
    } else {
      collectPatterns(value, `${path}.${key}`, out);
    }
  }
}

const context = (threadId: string, providerId: string, model: string, extra: { title?: string | null; metadata?: Record<string, unknown> } = {}) => ({
  pluginMetadata: extra.metadata ?? {},
  thread: { id: threadId, title: extra.title ?? null, parentThreadId: null, sourceThreadId: null },
  project: { id: "proj_personal", kind: "personal" as const, name: "Personal", gitRemoteUrl: null },
  environment: { id: "env", name: null, path: null, branchName: null, workspaceProvisionType: null },
  host: { id: "host", name: "host" },
  provider: { id: providerId, model, capabilities: { supportsNativeUserQuestion: false } },
  origin: { kind: null, pluginId: null },
});

let configure: Configure;
let tools: RegisteredTool[] = [];
let toolsByName = new Map<string, RegisteredTool>();
let botId = "";
let dispose: () => Promise<void> = async () => {};

function advertisedForAllScopes(): { name: string; scope: string; schema: unknown }[] {
  const scopes: [string, unknown][] = [
    ["main:claude", context("thr_main", "claude-code", "claude-opus-5-5", { metadata: { bot: botId } })],
    ["main:neon", context("thr_main", "acp-antigravity", "gemini-4-neon", { metadata: { bot: botId } })],
    ["conversation:claude", context("thr_kind_conv", "claude-code", "claude-opus-5-5", { metadata: { botConversation: botId } })],
    ["conversation:neon", context("thr_kind_conv", "acp-antigravity", "gemini-4-neon", { metadata: { botConversation: botId } })],
    ["worker:claude", context("thr_kind_worker", "claude-code", "claude-opus-5-5")],
    ["worker:neon", context("thr_kind_worker", "acp-antigravity", "gemini-4-neon")],
    ["lead:claude", context("thr_kind_lead", "claude-code", "claude-opus-5-5")],
    ["lead:neon", context("thr_kind_lead", "acp-antigravity", "gemini-4-neon")],
    ["runner:claude", context("thr_kind_runner", "claude-code", "claude-opus-5-5")],
    ["runner:neon", context("thr_kind_runner", "acp-antigravity", "gemini-4-neon")],
    ["ask:neon", context("thr_kind_ask", "acp-antigravity", "gemini-4-neon", { metadata: { studioAsk: true } })],
    ["review:neon", context("thr_kind_review", "acp-antigravity", "gemini-4-neon", { metadata: { botReview: botId } })],
    ["plain:claude", context("thr_kind_plain", "claude-code", "claude-opus-5-5")],
    ["plain:neon", context("thr_kind_plain", "acp-antigravity", "gemini-4-neon")],
  ];
  const out: { name: string; scope: string; schema: unknown }[] = [];
  for (const [scopeName, ctx] of scopes) {
    const result = configure(ctx);
    for (const entry of result.tools) {
      const name = typeof entry === "string" ? entry : entry.name;
      const tool = toolsByName.get(name);
      const schema =
        (typeof entry === "object" && entry.parameters !== undefined ? entry.parameters : undefined) ??
        tool?.inputSchema ??
        tool?.parameters?.toJSONSchema?.({ unrepresentable: "any" }) ??
        {};
      out.push({ name, scope: scopeName, schema });
    }
  }
  return out;
}

beforeAll(async () => {
  const thread = (threadId: string) => ({
    id: threadId, projectId: "proj_personal", environmentId: "env", providerId: "acp-antigravity",
    title: null, status: "idle", parentThreadId: null, sourceThreadId: null, createdAt: 1, updatedAt: 1, archivedAt: null,
  });
  const host = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      threads: { list: async () => [], get: async ({ threadId }: { threadId: string }) => thread(threadId) },
      projects: { list: async () => [] },
      providers: {
        catalog: async () => [
          { id: "claude-code", displayName: "Claude Code" },
          { id: "acp-antigravity", displayName: "Google Antigravity", info: { family: "acp" } },
        ],
      },
    },
  } as never);
  await plugin(host.bb);
  configure = host.harness.registrations.agentConfigurationProvider as unknown as Configure;
  const agentTools = (host.harness.registrations as unknown as {
    agentTools: Map<string, RegisteredTool> | RegisteredTool[];
  }).agentTools;
  tools = [...(agentTools instanceof Map ? agentTools.values() : agentTools)];
  toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  const database = host.bb.storage.database() as unknown as {
    prepare(sql: string): { get(): { id: string } | undefined; run(...args: unknown[]): unknown };
  };
  if (!database.prepare("SELECT id FROM bots LIMIT 1").get()) {
    database.prepare("INSERT INTO bots (id, name, avatar, state, created_at, updated_at) VALUES ('bot_main', 'Chief', 'C', 'active', 1, 1)").run();
  }
  botId = database.prepare("SELECT id FROM bots LIMIT 1").get()!.id;
  database.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at) VALUES ('thr_kind_conv', ?, 'conversation', 0, 'created', 1, 1)").run(botId);
  database.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at) VALUES ('thr_kind_worker', ?, 'worker', 0, 'created', 1, 1)").run(botId);
  database.prepare("INSERT INTO project_leads (project_id, lead_thread_id, created_at, updated_at) VALUES ('proj_other', 'thr_kind_lead', 1, 1)").run();
  database.prepare("INSERT INTO bot_runners (id, bot_id, name, job, thread_id, project_id, state, cadence, time, created_at, updated_at) VALUES ('run_t', ?, 'Inbox', 'Read the inbox.', 'thr_kind_runner', 'proj_personal', 'active', 'daily', '09:00', 1, 1)").run(botId);
  dispose = () => host.harness.lifecycle.dispose();
});

afterAll(() => dispose());

describe("advertised JSON Schema patterns are RE2-safe", () => {
  it("flags lookaround, backreferences, atomic groups, and possessive quantifiers", () => {
    expect(nonRe2Reason("^\\/(?!\\/)")).toBe("lookahead (?!");
    expect(nonRe2Reason("(?=foo)")).toBe("lookahead (?=");
    expect(nonRe2Reason("(?<=a)b")).toBe("lookbehind (?<=");
    expect(nonRe2Reason("(?<!a)b")).toBe("lookbehind (?<!");
    expect(nonRe2Reason("(?>abc)")).toBe("atomic group (?>");
    expect(nonRe2Reason("([a-z])\\1")).toBe("backreference \\1");
    expect(nonRe2Reason("a++")).toBe("possessive quantifier ++");
    // Safe equivalents and literals inside character classes pass.
    expect(nonRe2Reason("^\\/(?:[^/]|$)")).toBeNull();
    expect(nonRe2Reason("^\\/(?:[^/\\\\\\s][^\\\\\\s]*)?$")).toBeNull();
    expect(nonRe2Reason("^[(?!1]+$")).toBeNull();
  });

  it("rewritten single-slash path patterns match the exact same strings as the lookahead forms", () => {
    const samples = ["", "/", "/a", "/a/b", "/a//b", "//", "//evil.com", "/ ", "/a b", "/\\", "/a\\b", "http://example.com", "foo", "/\n"];
    const oldRoute = /^\/(?!\/)/;
    const newRoute = /^\/(?:[^/]|$)/;
    for (const s of samples) expect(newRoute.test(s), `route(${JSON.stringify(s)})`).toBe(oldRoute.test(s));

    const oldHealth = /^\/(?![/\\])[^\\\s]*$/;
    const newHealth = /^\/(?:[^/\\\s][^\\\s]*)?$/;
    for (const s of samples) expect(newHealth.test(s), `health(${JSON.stringify(s)})`).toBe(oldHealth.test(s));
  });

  it("every registered and merged Studio agent tool advertises only RE2-safe patterns", () => {
    expect(tools.length).toBeGreaterThan(0);
    const advertised = advertisedForAllScopes();
    expect(advertised.length).toBeGreaterThan(0);

    const failures: string[] = [];
    for (const item of advertised) {
      const found: { path: string; pattern: string }[] = [];
      collectPatterns(item.schema, `${item.scope}:${item.name}`, found);
      for (const { path, pattern } of found) {
        const reason = nonRe2Reason(pattern);
        if (reason) failures.push(`${path}: ${JSON.stringify(pattern)} (${reason})`);
      }
    }
    for (const tool of tools) {
      const schemas: [string, unknown][] = [];
      if (tool.inputSchema) schemas.push(["inputSchema", tool.inputSchema]);
      if (typeof tool.parameters?.toJSONSchema === "function") {
        schemas.push(["parameters", tool.parameters.toJSONSchema({ unrepresentable: "any" })]);
      }
      for (const [label, schema] of schemas) {
        const found: { path: string; pattern: string }[] = [];
        collectPatterns(schema, `registered:${tool.name}.${label}`, found);
        for (const { path, pattern } of found) {
          const reason = nonRe2Reason(pattern);
          if (reason) failures.push(`${path}: ${JSON.stringify(pattern)} (${reason})`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("every Studio RPC contract schema advertises only RE2-safe patterns", () => {
    const contracts: [string, Record<string, { input?: { toJSONSchema?: (opts?: unknown) => unknown }; output?: { toJSONSchema?: (opts?: unknown) => unknown } }>][] = [
      ["rpc", rpcContract as never],
      ["windows", windowsContract as never],
      ["health", healthSchemas(z).contract as never],
    ];
    const failures: string[] = [];
    for (const [group, contract] of contracts) {
      for (const [name, def] of Object.entries(contract)) {
        for (const side of ["input", "output"] as const) {
          const schema = def[side]?.toJSONSchema?.({ unrepresentable: "any" });
          if (!schema) continue;
          const found: { path: string; pattern: string }[] = [];
          collectPatterns(schema, `${group}:${name}.${side}`, found);
          for (const { path, pattern } of found) {
            const reason = nonRe2Reason(pattern);
            if (reason) failures.push(`${path}: ${JSON.stringify(pattern)} (${reason})`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
