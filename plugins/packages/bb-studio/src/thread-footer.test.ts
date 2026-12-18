import { describe, expect, it, vi } from "vitest";
import { CATALOG_RETRY_MS, CHECKOUT_TTL_MS, checkoutLabel, createThreadFooter } from "./thread-footer";

type Over = Partial<Record<"thread" | "options" | "project" | "git" | "models", unknown>>;

const THREAD = {
  id: "thr_1", providerId: "claude-code", projectId: "proj_1", environmentId: "env_1",
  environment: { id: "env_1", hostId: "host_1", branchName: "bb/set-up-branch", isGitRepo: true },
  host: { id: "host_1", name: "build-box", type: "persistent", machineProviderId: null },
  environmentHostName: "build-box",
};
const branch = (name: string) => ({ outcome: "available", workspace: { checkout: { kind: "branch", branchName: name, headSha: "abc1234def" } } });

function fake(over: Over = {}) {
  const pick = (key: keyof Over, fallback: unknown) => vi.fn(async () => {
    const value = key in over ? over[key] : fallback;
    if (value instanceof Error) throw value;
    return value;
  });
  const api = {
    threads: { get: pick("thread", THREAD), defaultExecutionOptions: pick("options", { model: "claude-opus-5-5", reasoningLevel: "medium", permissionMode: "full" }) },
    projects: { get: pick("project", { id: "proj_1", name: "bb-studio" }) },
    plugins: { callRpc: pick("git", branch("bb/live-branch")) },
    providers: { models: pick("models", { models: [{ model: "claude-opus-5-5", displayName: "Opus 5.5" }] }) },
  };
  return api;
}

describe("thread footer", () => {
  it("reads a thread's project, machine, live checkout, model and permission mode off BB without blocking on git", async () => {
    const api = fake();
    const footer = createThreadFooter(api as never);
    // Cold miss returns stored branchName immediately while kicking off background workspaceStatus.
    expect(await footer("thr_1")).toEqual({
      projectName: "bb-studio", machine: { id: "host_1", name: "build-box", type: "persistent", machineProviderId: null },
      checkout: { label: "bb/set-up-branch", title: "Branch: bb/set-up-branch", rowLabel: "Branch" },
      environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", modelName: "Opus 5.5", reasoningLevel: "medium", permissionMode: "full",
    });
    expect(api.threads.get).toHaveBeenCalledWith({ threadId: "thr_1", include: "environment,host" });
    expect(api.plugins.callRpc).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "bb--git", method: "workspaceStatus", input: { environmentId: "env_1" } }));
    // Once background git refresh resolves, the next call serves the live checkout.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await footer("thr_1"))?.checkout).toEqual({ label: "bb/live-branch", title: "Branch: bb/live-branch", rowLabel: "Branch" });
  });

  it("shows the branch checked out now, serves stale while revalidating, and reads git at most once a minute", async () => {
    let now = 1_000;
    const api = fake();
    const footer = createThreadFooter(api as never, () => now);
    expect((await footer("thr_1"))?.checkout?.label).toBe("bb/set-up-branch");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await footer("thr_1"))?.checkout?.label).toBe("bb/live-branch");
    // The worker switches branch; within the minute the kept read answers, after it git refreshes in background.
    api.plugins.callRpc.mockResolvedValue(branch("bb/switched"));
    now += CHECKOUT_TTL_MS - 1;
    expect((await footer("thr_1"))?.checkout?.label).toBe("bb/live-branch");
    expect(api.plugins.callRpc).toHaveBeenCalledTimes(1);
    now += 2;
    // Stale-while-revalidate: returns the previous cached branch immediately and triggers one background refresh.
    expect((await footer("thr_1"))?.checkout?.label).toBe("bb/live-branch");
    expect(api.plugins.callRpc).toHaveBeenCalledTimes(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await footer("thr_1"))?.checkout?.label).toBe("bb/switched");
    expect(api.plugins.callRpc).toHaveBeenCalledTimes(2);
  });

  it("falls back to the environment's branch only when git can't be read; none for a folder that isn't a git checkout", async () => {
    const errFooter = createThreadFooter(fake({ git: new Error("plugin off") }) as never);
    expect((await errFooter("thr_1"))?.checkout).toEqual({ label: "bb/set-up-branch", title: "Branch: bb/set-up-branch", rowLabel: "Branch" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await errFooter("thr_1"))?.checkout).toEqual({ label: "bb/set-up-branch", title: "Branch: bb/set-up-branch", rowLabel: "Branch" });

    const unavailFooter = createThreadFooter(fake({ git: { outcome: "unavailable" } }) as never);
    expect((await unavailFooter("thr_1"))?.checkout?.label).toBe("bb/set-up-branch");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await unavailFooter("thr_1"))?.checkout?.label).toBe("bb/set-up-branch");

    const nonGitFooter = createThreadFooter(fake({ git: { outcome: "not_applicable" } }) as never);
    expect((await nonGitFooter("thr_1"))?.checkout?.label).toBe("bb/set-up-branch");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await nonGitFooter("thr_1"))?.checkout).toBeNull();
  });

  it("returns immediately without waiting on slow git, and deduplicates concurrent background refreshes", async () => {
    let answer: (value: unknown) => void = () => {};
    const api = fake();
    api.plugins.callRpc.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const footer = createThreadFooter(api as never, Date.now, 1_500);
    const start = Date.now();
    const [first, second] = await Promise.all([footer("thr_1"), footer("thr_1")]);
    expect(Date.now() - start).toBeLessThan(200);
    expect(api.plugins.callRpc).toHaveBeenCalledTimes(1);
    expect(first?.checkout).toEqual({ label: "bb/set-up-branch", title: "Branch: bb/set-up-branch", rowLabel: "Branch" });
    expect(second?.checkout?.label).toBe("bb/set-up-branch");
    answer(branch("bb/late"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await footer("thr_1"))?.checkout?.label).toBe("bb/late");
  });

  it("never waits on the model catalog, and doesn't ask a provider whose catalog failed again for a while", async () => {
    let now = 1_000;
    let release: () => void = () => {};
    const api = fake();
    api.providers.models.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ models: [{ model: "claude-opus-5-5", displayName: "Opus Prime" }] }); }));
    const footer = createThreadFooter(api as never, () => now);
    // The catalog is still loading: BB's fallback name, at once.
    expect((await footer("thr_1"))?.modelName).toBe("Opus 5.5");
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await footer("thr_1"))?.modelName).toBe("Opus Prime");
    const failing = fake({ models: new Error("offline") });
    const other = createThreadFooter(failing as never, () => now);
    await other("thr_1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await other("thr_1");
    expect(failing.providers.models).toHaveBeenCalledTimes(1);
    now += CATALOG_RETRY_MS + 1;
    await other("thr_1");
    expect(failing.providers.models).toHaveBeenCalledTimes(2);
  });

  it("labels a detached or empty checkout as BB does", () => {
    expect(checkoutLabel({ kind: "branch", branchName: "main" })).toEqual({ label: "main", title: "Branch: main", rowLabel: "Branch" });
    expect(checkoutLabel({ kind: "detached", headSha: "abc1234def5678" })).toEqual({ label: "detached abc1234", title: "Detached HEAD: abc1234def5678", rowLabel: "Checkout" });
    expect(checkoutLabel({ kind: "detached", headSha: null })).toEqual({ label: "detached HEAD", title: "Detached HEAD", rowLabel: "Checkout" });
    expect(checkoutLabel({ kind: "unborn", branchName: "main" }).label).toBe("main (empty)");
    expect(checkoutLabel({ kind: "unknown", reason: "busy" }).title).toBe("Unknown checkout: busy");
  });

  it("names no project for the personal project, as BB's footer doesn't", async () => {
    const api = fake({ thread: { ...THREAD, projectId: "proj_personal" } });
    expect((await createThreadFooter(api as never)("thr_1"))?.projectName).toBeNull();
    expect(api.projects.get).not.toHaveBeenCalled();
  });

  it("keeps the machine's stored name when its host can't be read (a removed machine)", async () => {
    const footer = await createThreadFooter(fake({ thread: { ...THREAD, host: null, environmentHostName: "old-box" } }) as never)("thr_1");
    expect(footer?.machine).toEqual({ id: "host_1", name: "old-box", type: null, machineProviderId: null });
  });

  it("leaves out what BB doesn't say and keeps the rest; null for a thread BB doesn't have", async () => {
    const footer = await createThreadFooter(fake({ options: null, models: new Error("offline"), thread: { ...THREAD, environmentId: null, environment: null, host: null, environmentHostName: null } }) as never)("thr_1");
    expect(footer).toMatchObject({ projectName: "bb-studio", machine: null, checkout: null, model: null, modelName: null, reasoningLevel: null, permissionMode: null });
    // No catalog: BB's fallback name for the model.
    expect((await createThreadFooter(fake({ models: new Error("offline") }) as never)("thr_1"))?.modelName).toBe("Opus 5.5");
    expect(await createThreadFooter(fake({ thread: new Error("404") }) as never)("thr_x")).toBeNull();
  });
});
