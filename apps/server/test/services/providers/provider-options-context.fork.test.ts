import { describe, expect, it } from "vitest";
import {
  createProject,
  createThread,
  getOwnerUserId,
  noopNotifier,
  patchThreadPluginMetadata,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { forkProviderOptionsContext } from "../../../src/services/providers/provider-options-context.fork.js";

function setup(originPluginId?: string) {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, { name: "test-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "test-project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/source" },
  });
  const thread = createThread(db, noopNotifier, {
    createdByUserId: getOwnerUserId(db),
    projectId: project.id,
    providerId: "codex",
    ...(originPluginId ? { originPluginId } : {}),
  });
  const providerRegistry = {
    get: (providerId: string) =>
      providerId === "codex" ? { pluginId: "provider-codex" } : null,
  };
  return { db, thread, deps: { db, providerRegistry } };
}

describe("the provider options context (BB Studio)", () => {
  it("carries the thread's metadata under the provider plugin's own id", () => {
    const { db, thread, deps } = setup();
    patchThreadPluginMetadata(db, {
      threadId: thread.id,
      pluginId: "provider-codex",
      set: { experimental_computerUse: false },
      remove: [],
    });
    patchThreadPluginMetadata(db, {
      threadId: thread.id,
      pluginId: "studio",
      set: { experimental_computerUse: true },
      remove: [],
    });
    expect(forkProviderOptionsContext(deps, "codex", thread.id)).toEqual({
      experimental_pluginMetadata: { experimental_computerUse: false },
      experimental_originPluginMetadata: {},
    });
  });

  it("is an empty namespace without metadata, and nothing for a provider no plugin owns", () => {
    const { thread, deps } = setup();
    expect(forkProviderOptionsContext(deps, "codex", thread.id)).toEqual({
      experimental_pluginMetadata: {},
      experimental_originPluginMetadata: {},
    });
    expect(forkProviderOptionsContext(deps, "unknown", thread.id)).toEqual({});
  });

  it("carries the metadata of the plugin that started the thread, which it seeds before the first turn", () => {
    const { db, thread, deps } = setup("studio");
    patchThreadPluginMetadata(db, {
      threadId: thread.id,
      pluginId: "studio",
      set: { studioAsk: true, experimental_sandbox: "read-only" },
      remove: [],
    });
    patchThreadPluginMetadata(db, {
      threadId: thread.id,
      pluginId: "another-plugin",
      set: { experimental_sandbox: "read-only" },
      remove: [],
    });
    expect(forkProviderOptionsContext(deps, "codex", thread.id)).toEqual({
      experimental_pluginMetadata: {},
      experimental_originPluginMetadata: {
        studioAsk: true,
        experimental_sandbox: "read-only",
      },
    });
  });
});
