import { describe, expect, it } from "vitest";
import { checkProfiles, defaultProfiles, handOffTarget, INSTANT_ID, isReadOnly, newProfileId, parseAutoModel, ProfileStore, PROFILES_BACKUP_KV_KEY, PROFILES_KV_KEY, WORK_ID, type ProfileSettings } from "./profiles";

function kv(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: async <T,>(key: string) => values.get(key) as T | undefined,
    set: async (key: string, value: unknown) => { values.set(key, value); },
  };
}

describe("profiles", () => {
  it("ship Instant and Work: Instant reads on Auto with the web, never in the sidebar, and hands off to Work", () => {
    const { profiles, newDefault } = defaultProfiles();
    expect(newDefault).toBe(INSTANT_ID);
    const [instant, work] = profiles;
    expect(instant).toMatchObject({ id: INSTANT_ID, name: "Instant", icon: "ϟ", model: { kind: "auto", fast: "", strong: "" }, webSearch: true, changes: "off", bot: "none", workspace: "none", inSidebar: false, handOffTo: WORK_ID });
    expect(work).toMatchObject({ id: WORK_ID, name: "Work", icon: "✳", model: { kind: "bot" }, changes: "default", bot: "primary", workspace: "bot", inSidebar: true, handOffTo: null });
    expect(isReadOnly(instant!)).toBe(true);
    expect(isReadOnly(work!)).toBe(false);
    expect(checkProfiles(defaultProfiles())).toEqual({ ok: true, value: defaultProfiles() });
  });

  it("keep an Instant profile with no Bot, workspace or sidebar row, while allowing any provider model", () => {
    const base = defaultProfiles();
    const instant = base.profiles[0]!;
    const set = (patch: Record<string, unknown>) => checkProfiles({ ...base, profiles: [{ ...instant, ...patch }, base.profiles[1]] });
    expect(set({ model: { kind: "bot" } })).toMatchObject({ ok: false, error: expect.stringContaining("no Bot") });
    const anyProvider = set({ model: { kind: "fixed", providerId: "antigravity", model: "claude-opus-5-5" } });
    expect(anyProvider.ok && anyProvider.value.profiles[0]).toMatchObject({ model: { kind: "fixed", providerId: "antigravity", model: "claude-opus-5-5" } });
    const cleaned = set({ bot: "primary", workspace: "bot", inSidebar: true, model: { kind: "fixed", providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "max" } });
    expect(cleaned.ok && cleaned.value.profiles[0]).toMatchObject({ bot: "none", workspace: "none", inSidebar: false, model: { kind: "fixed", providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "max" } });
  });

  it("refuse what can't work: no profiles, no name, a shared id, a hand-off to a read-only profile", () => {
    const base = defaultProfiles();
    expect(checkProfiles({ profiles: [] })).toMatchObject({ ok: false });
    expect(checkProfiles({ ...base, profiles: [{ ...base.profiles[0]!, name: " " }, base.profiles[1]] })).toMatchObject({ ok: false, error: "Every profile needs a name." });
    expect(checkProfiles({ ...base, profiles: [base.profiles[0], { ...base.profiles[1]!, id: INSTANT_ID }] })).toMatchObject({ ok: false, error: expect.stringContaining("share the id") });
    const quiet = { ...base.profiles[0]!, id: "quiet", name: "Quiet", handOffTo: null };
    expect(checkProfiles({ ...base, profiles: [{ ...base.profiles[0]!, handOffTo: "quiet" }, base.profiles[1], quiet] })).toMatchObject({ ok: false, error: expect.stringContaining("can't change things") });
    // A hand-off to a profile that's gone is dropped; a default that's gone falls to the first.
    const dropped = checkProfiles({ profiles: [{ ...base.profiles[0]!, handOffTo: "gone" }], newDefault: "gone" });
    expect(dropped.ok && dropped.value).toMatchObject({ newDefault: INSTANT_ID, profiles: [{ handOffTo: null }] });
  });

  it("hand off to the named profile, else the first that can change things", () => {
    const base = defaultProfiles();
    expect(handOffTarget(base, INSTANT_ID)?.id).toBe(WORK_ID);
    const other = { ...base.profiles[1]!, id: "home", name: "Home" };
    const none: ProfileSettings = { ...base, profiles: [{ ...base.profiles[0]!, handOffTo: null }, other, base.profiles[1]!] };
    expect(handOffTarget(none, INSTANT_ID)?.id).toBe("home");
    // An old chat whose profile is gone still hands off.
    expect(handOffTarget(base, "gone")?.id).toBe(WORK_ID);
    expect(handOffTarget({ ...base, profiles: [base.profiles[0]!] }, INSTANT_ID)).toBeNull();
  });

  it("read an Auto tier and name a new profile", () => {
    expect(parseAutoModel("codex/gpt-6-luna")).toEqual({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: null });
    expect(parseAutoModel("")).toBeNull();
    expect(parseAutoModel("codex/")).toBeNull();
    expect(newProfileId([INSTANT_ID, WORK_ID, "profile-1"])).toBe("profile-2");
  });
});

describe("the profile store", () => {
  it("seeds the defaults on first read, taking Instant's Auto tiers from Ask v1's models", async () => {
    const store = kv({ "settings:values": { askFastModel: "codex/gpt-6-luna", askStrongModel: "codex/gpt-6.2-sol", other: 1 } });
    const settings = await new ProfileStore(store).get();
    expect(settings.profiles[0]!.model).toEqual({ kind: "auto", fast: "codex/gpt-6-luna", strong: "codex/gpt-6.2-sol" });
    expect(store.values.get(PROFILES_KV_KEY)).toEqual(settings);
    // Without them: the tiers' defaults.
    expect((await new ProfileStore(kv()).get()).profiles[0]!.model).toEqual({ kind: "auto", fast: "", strong: "" });
  });

  it("saves an edit only once it checks, and reads it back", async () => {
    const store = kv();
    const profiles = new ProfileStore(store);
    const base = await profiles.get();
    const edited = { ...base, profiles: [base.profiles[0], { ...base.profiles[1]!, name: "Deep work", changes: "full" }], newDefault: WORK_ID };
    expect(await profiles.set(edited)).toMatchObject({ newDefault: WORK_ID, profiles: [{ id: INSTANT_ID }, { name: "Deep work", changes: "full" }] });
    await expect(profiles.set({ profiles: [] })).rejects.toThrow("at least one");
    expect((await new ProfileStore(store).get()).profiles[1]!.name).toBe("Deep work");
    expect(new ProfileStore(store).notice()).toBeNull();
  });

  it("never overwrites a stored value that no longer checks: keeps a copy, uses the defaults and says so until a save", async () => {
    const store = kv();
    const broken = { profiles: "broken" };
    store.values.set(PROFILES_KV_KEY, broken);
    const profiles = new ProfileStore(store, () => 7);
    expect((await profiles.get()).profiles.map((each) => each.id)).toEqual([INSTANT_ID, WORK_ID]);
    expect(store.values.get(PROFILES_KV_KEY)).toBe(broken);
    expect(store.values.get(PROFILES_BACKUP_KV_KEY)).toEqual({ at: 7, error: expect.any(String), value: broken });
    expect(profiles.notice()).toMatch(/^The saved profiles couldn't be read \(.+\)\. These are the defaults until you save; the saved ones are kept as a copy\.$/);
    await profiles.set(defaultProfiles());
    expect(profiles.notice()).toBeNull();
    expect(store.values.get(PROFILES_KV_KEY)).toEqual(defaultProfiles());
    expect(store.values.get(PROFILES_BACKUP_KV_KEY)).toMatchObject({ value: broken });
  });
});
