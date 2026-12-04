import { describe, expect, it, vi } from "vitest";
import { threadFooter } from "./thread-footer";

function sdk(over: Partial<Record<"thread" | "options" | "project" | "environment" | "host", unknown>> = {}) {
  const pick = <T>(key: keyof typeof over, fallback: T) => vi.fn(async () => {
    const value = key in over ? over[key] : fallback;
    if (value instanceof Error) throw value;
    return value;
  });
  return {
    threads: {
      get: pick("thread", { id: "thr_1", providerId: "claude-code", projectId: "proj_1", environmentId: "env_1" }),
      defaultExecutionOptions: pick("options", { model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: "full" }),
    },
    projects: { get: pick("project", { id: "proj_1", name: "bb-studio" }) },
    environments: { get: pick("environment", { id: "env_1", hostId: "host_1", branchName: "bb/worker-branch", isGitRepo: true }) },
    hosts: { get: pick("host", { id: "host_1", name: "build-box", type: "persistent", machineProviderId: null }) },
  } as never;
}

describe("threadFooter", () => {
  it("reads a thread's project, machine, branch, model and permission mode off BB", async () => {
    expect(await threadFooter(sdk(), "thr_1")).toEqual({
      projectName: "bb-studio", machine: { id: "host_1", name: "build-box", type: "persistent", machineProviderId: null }, branch: "bb/worker-branch",
      environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: "full",
    });
  });

  it("leaves out a part BB doesn't say, or fails to read, and keeps the rest", async () => {
    const footer = await threadFooter(sdk({ host: new Error("gone"), options: null, environment: { hostId: "host_1", branchName: "main", isGitRepo: false } }), "thr_1");
    expect(footer).toMatchObject({ projectName: "bb-studio", machine: null, branch: null, model: null, permissionMode: null, providerId: "claude-code" });
    expect(await threadFooter(sdk({ thread: { id: "thr_1", providerId: "codex", projectId: null, environmentId: null } }), "thr_1"))
      .toMatchObject({ projectName: null, machine: null, branch: null, environmentId: null, model: "claude-opus-5-5" });
  });

  it("is null for a thread BB doesn't have", async () => {
    expect(await threadFooter(sdk({ thread: new Error("404") }), "thr_x")).toBeNull();
  });
});
