import { afterEach, expect, test } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { registerCode } from "./server";
import { registerCodeApp } from "./register";
import { MIGRATIONS } from "./server/store";
import { codeContract } from "../kit/code-contract";
import { rpcContract } from "./contract";
import { newTabTitle } from "../tab-kinds";
import { builtinItemAt, canonicalPath } from "../builtins";
import { parseStudioMentionReference, parseStudioItemHref, studioTextReferences } from "../kit/contract";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((dispose) => dispose())); });

test("Studio owns all six code tools and every prefixed RPC", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "studio" });
  cleanup.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database(); bb.storage.migrate(db, MIGRATIONS);
  const code = registerCode(bb, db);
  const workspace = code.store.create({ title: "Repo", folders: ["/repo"], projectId: null });
  expect(await code.provider.studio_get({ ids: [workspace.id] })).toMatchObject({ items: [{ id: workspace.id, href: `/plugins/studio/studio/workspaces/${workspace.id}` }] });
  expect(harness.registrations.agentTools.map((tool) => tool.name).sort()).toEqual(["code_comment_reply", "code_comments", "code_edit", "code_editor_state", "code_show", "code_workspace_open"]);
  expect(Object.keys(rpcContract)).toEqual(Object.keys(codeContract).map((method) => `code.${method}`));
  expect(await harness.behavior.callRpc("code.get", { id: "missing" })).toMatchObject({ workspace: null });
});

test("keeps the + menu tab and file opener ids, and registers no header button", async () => {
  const app = await loadPluginApp(async () => ({ default: definePluginApp(registerCodeApp) }));
  expect(app.tabs.map((tab) => [tab.id, tab.context.kind, tab.availability])).toEqual([["code", "thread", "action"]]);
  // Listed on BB's New Tab page, named as the tab kinds registry names it.
  expect((app.tabs[0] as { experimental_showInNewTab?: unknown }).experimental_showInNewTab).toBeUndefined();
  expect(app.tabs[0]!.title).toBe(newTabTitle("code"));
  expect(app.fileOpeners.map((opener) => opener.id)).toEqual(["vscode"]);
  expect(app.threadActions.filter((action) => action.placement === "header")).toEqual([]);
});

test("old addresses, item ids and mentions resolve to the same workspace in Studio", () => {
  const path = "/plugins/studio-code/workspaces/cws_123";
  const canonical = "/plugins/studio/studio/workspaces/cws_123";
  const ref = { pluginId: "studio-code", id: "cws_123" };
  expect(canonicalPath(path + "?x=1#y")).toBe(canonical + "?x=1#y");
  expect(builtinItemAt(path)).toMatchObject({ ...ref, href: canonical });
  expect(parseStudioItemHref(path)).toEqual(ref);
  expect(parseStudioItemHref(canonical)).toEqual(ref);
  expect(studioTextReferences("item:studio-code:cws_123")).toEqual([{ ref, kind: "mention" }]);
  expect(parseStudioMentionReference("studio-code", "workspace:cws_123")).toEqual(ref);
  expect(parseStudioMentionReference("studio", "workspace:cws_123")).toEqual(ref);
});

test("combines code and extra turnContext without mutating system instructions and isolates errors", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "studio" });
  cleanup.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database(); bb.storage.migrate(db, MIGRATIONS);

  const warnings: string[] = [];
  bb.log.warn = (message: string) => { warnings.push(message); };

  let contributorCalled = false;
  const origContribute = bb.agents.contributeInstructions.bind(bb.agents);
  bb.agents.contributeInstructions = ((fn: (ctx: { threadId: string; projectId: string }) => string | null) => {
    contributorCalled = true;
    return origContribute(fn as never);
  }) as typeof bb.agents.contributeInstructions;

  let mode: "ok" | "throw" = "ok";
  const code = registerCode(bb, db, {
    extraInstructions: ({ threadId }) => {
      if (mode === "throw") throw new Error("extra boom");
      return `Extra for ${threadId}`;
    },
  });

  expect(contributorCalled).toBe(false);
  expect(code.turnContext("thr_1", "proj_1")).toBe("Extra for thr_1");

  // Extra throwing logs a warning and returns null cleanly instead of propagating
  mode = "throw";
  expect(code.turnContext("thr_1", "proj_1")).toBeNull();
  expect(warnings.some((w) => w.includes("extra turnContext failed") && w.includes("extra boom"))).toBe(true);

  // Code part throwing logs a warning while still returning extraInstructions
  mode = "ok";
  code.store.list = () => { throw new Error("store boom"); };
  expect(code.turnContext("thr_2", "proj_1")).toBe("Extra for thr_2");
  expect(warnings.some((w) => w.includes("code turnContext failed") && w.includes("store boom"))).toBe(true);
});
