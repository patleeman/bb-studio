// Profiles (Ask v2): what a new chat starts with. The New page's composer
// picks one; New (BB's Mod+N, the New row) opens on the default one. Instant
// and Work ship by default; the user edits them or adds more in Settings › Profiles.
//
// A profile that can't change things is an Instant chat: a hidden thread in
// the ask lockdown (src/ask/service.ts: Codex's read-only sandbox, other
// plugins' tools cut to Memex's reads, Studio's reads only), with no Bot and
// no workspace, listed under the New page and never in the sidebar. A profile
// that can change things starts a normal thread: a conversation of its Bot,
// or a plain thread when it has none. "Hand off to" names the profile an
// Instant chat becomes when it needs to change something.
//
// The frontend imports this file: keep it free of server and root SDK imports.

/** The model a chat starts on. */
export type ProfileModel =
  /** Instant's routing (src/ask/route.ts): each question's tier picks a Codex model; "" is the tier's default. */
  | { kind: "auto"; fast: string; strong: string }
  /** The Bot's default model (Studio's Default model). */
  | { kind: "bot" }
  | { kind: "fixed"; providerId: string; model: string; reasoningLevel: string | null };

/** Off: the ask lockdown (read-only). Otherwise the permission mode the chat runs in; "default" is what BB starts it with. */
export type ProfileChanges = "off" | "default" | "accept-edits" | "auto" | "full";
export const PROFILE_CHANGES: readonly ProfileChanges[] = ["off", "default", "accept-edits", "auto", "full"];
export const CHANGES_LABELS: Record<ProfileChanges, string> = { off: "Off (read only)", default: "As BB starts it", "accept-edits": "Accept edits", auto: "Approve for me", full: "Full access" };

/** "none", "primary" (the user's first Bot), or a Bot's id. */
export type ProfileBot = string;
/** "none": no project or checkout (the personal workspace on this machine). "bot": the Bot's project and its default workspace. */
export type ProfileWorkspace = "none" | "bot";

export interface Profile {
  id: string;
  name: string;
  /** One or two characters drawn before the name ("ϟ"). */
  icon: string;
  /** The line the New page shows under the composer. */
  description: string;
  model: ProfileModel;
  webSearch: boolean;
  changes: ProfileChanges;
  bot: ProfileBot;
  workspace: ProfileWorkspace;
  /** Its chats show in the sidebar. Always off for a read-only profile: an Instant chat lives under New. */
  inSidebar: boolean;
  /** The profile an Instant chat becomes on Hand off; null for none. */
  handOffTo: string | null;
}

export interface ProfileSettings {
  profiles: Profile[];
  /** The profile New opens with (BB's Mod+N, the New row). */
  newDefault: string;
}

export const INSTANT_ID = "instant";
export const WORK_ID = "work";
export const MAX_PROFILES = 12;
/**
 * The hand-off shortcut on a Mac (the command's default binding: src/ask/ui/Handoff.tsx). Not ⇧⌘↵: BB binds that to
 * Open terminal, and a plugin default that conflicts is dropped.
 */
export const HAND_OFF_KEYS = "⌥⌘↵";

export function defaultProfiles(auto: { fast?: string; strong?: string } = {}): ProfileSettings {
  return {
    profiles: [
      {
        id: INSTANT_ID, name: "Instant", icon: "ϟ", description: "Quick answers with web search. Reads, never changes.",
        model: { kind: "auto", fast: auto.fast ?? "", strong: auto.strong ?? "" }, webSearch: true, changes: "off",
        bot: "none", workspace: "none", inSidebar: false, handOffTo: WORK_ID,
      },
      {
        id: WORK_ID, name: "Work", icon: "✳", description: "A conversation with your Bot. Can change things.",
        model: { kind: "bot" }, webSearch: true, changes: "default",
        bot: "primary", workspace: "bot", inSidebar: true, handOffTo: null,
      },
    ],
    newDefault: INSTANT_ID,
  };
}

/** A read-only (Instant) profile: its chats run in the ask lockdown. */
export const isReadOnly = (profile: Pick<Profile, "changes">): boolean => profile.changes === "off";

const text = (value: unknown, max: number, fallback: string): string => {
  const out = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
  return out || fallback;
};
const modelSetting = (value: unknown): string => (typeof value === "string" ? value.trim().slice(0, 200) : "");

function checkModel(value: unknown, readOnly: boolean): ProfileModel | string {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (raw.kind === "auto") return { kind: "auto", fast: modelSetting(raw.fast), strong: modelSetting(raw.strong) };
  if (raw.kind === "bot") return readOnly ? "A read-only profile runs on Codex: pick Auto or a Codex model." : { kind: "bot" };
  if (raw.kind === "fixed") {
    const providerId = typeof raw.providerId === "string" ? raw.providerId.trim() : "";
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    if (!providerId || !model) return "Pick a model.";
    if (readOnly && providerId !== "codex") return "A read-only profile runs on Codex, the provider that keeps it read-only: pick a Codex model, or let it change things.";
    const reasoningLevel = typeof raw.reasoningLevel === "string" && raw.reasoningLevel.trim() ? raw.reasoningLevel.trim() : null;
    return { kind: "fixed", providerId: providerId.slice(0, 100), model: model.slice(0, 200), reasoningLevel };
  }
  return "Pick a model.";
}

/** Profile settings checked and cleaned; an error in plain words otherwise. */
export function checkProfiles(value: unknown): { ok: true; value: ProfileSettings } | { ok: false; error: string } {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const list = Array.isArray(raw.profiles) ? raw.profiles : [];
  if (!list.length) return { ok: false, error: "Keep at least one profile." };
  if (list.length > MAX_PROFILES) return { ok: false, error: `At most ${MAX_PROFILES} profiles.` };
  const profiles: Profile[] = [];
  const ids = new Set<string>();
  for (const each of list) {
    const item = each && typeof each === "object" ? each as Record<string, unknown> : {};
    const id = typeof item.id === "string" && /^[a-z0-9_-]{1,40}$/.test(item.id) ? item.id : null;
    if (!id) return { ok: false, error: "A profile has no id." };
    if (ids.has(id)) return { ok: false, error: `Two profiles share the id ${id}.` };
    ids.add(id);
    const name = text(item.name, 40, "");
    if (!name) return { ok: false, error: "Every profile needs a name." };
    const changes = PROFILE_CHANGES.find((mode) => mode === item.changes) ?? "default";
    const readOnly = changes === "off";
    const model = checkModel(item.model, readOnly);
    if (typeof model === "string") return { ok: false, error: `${name}: ${model}` };
    const bot = typeof item.bot === "string" && item.bot.trim() ? item.bot.trim().slice(0, 100) : "none";
    profiles.push({
      id, name, icon: text(item.icon, 4, "•"), description: text(item.description, 160, ""), model,
      webSearch: item.webSearch !== false, changes,
      // Read-only chats have no Bot, no workspace and no sidebar row: the lockdown is the ask's.
      bot: readOnly ? "none" : bot,
      workspace: readOnly ? "none" : item.workspace === "bot" ? "bot" : "none",
      inSidebar: readOnly ? false : item.inSidebar !== false,
      handOffTo: typeof item.handOffTo === "string" && item.handOffTo && item.handOffTo !== id ? item.handOffTo : null,
    });
  }
  for (const profile of profiles) {
    if (!profile.handOffTo) continue;
    const target = profiles.find((each) => each.id === profile.handOffTo);
    if (!target) profile.handOffTo = null;
    else if (isReadOnly(target)) return { ok: false, error: `${profile.name} hands off to ${target.name}, which can't change things: hand off to a profile that can.` };
  }
  const newDefault = typeof raw.newDefault === "string" && ids.has(raw.newDefault) ? raw.newDefault : profiles[0]!.id;
  return { ok: true, value: { profiles, newDefault } };
}

export function profileById(settings: ProfileSettings, id: string | null | undefined): Profile | null {
  return settings.profiles.find((each) => each.id === id) ?? null;
}

/** The profile a chat of `profileId` hands off to: its own setting, else the first profile that can change things. */
export function handOffTarget(settings: ProfileSettings, profileId: string | null | undefined): Profile | null {
  const from = profileById(settings, profileId);
  const named = from?.handOffTo ? profileById(settings, from.handOffTo) : null;
  if (named && !isReadOnly(named)) return named;
  return settings.profiles.find((each) => !isReadOnly(each)) ?? null;
}

/** An Auto tier's "provider/model" as the composer shows it, at low reasoning (the fast tier's); null for the default. */
export function parseAutoModel(value: string): { providerId: string; model: string; reasoningLevel: string | null } | null {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { providerId: value.slice(0, slash).trim(), model: value.slice(slash + 1).trim(), reasoningLevel: null };
}

/** A fresh id for a new profile. */
export function newProfileId(taken: readonly string[]): string {
  for (let n = 1; ; n += 1) {
    const id = `profile-${n}`;
    if (!taken.includes(id)) return id;
  }
}

/** Studio's KV key for the profile settings. */
export const PROFILES_KV_KEY = "ask:profiles";
/** Where a stored value that no longer checks is copied before the defaults are used ({ at, error, value }). */
export const PROFILES_BACKUP_KV_KEY = "ask:profiles:unreadable";
/** Studio's settings record in the KV (src/settings/store.ts): the old Ask models seed Instant's Auto tiers. */
const SETTINGS_KV_KEY = "settings:values";

export interface ProfilesKv {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

/**
 * The profile settings in Studio's KV. The first read seeds the defaults,
 * with Instant's Auto tiers taken from Ask v1's models (askFastModel,
 * askStrongModel in Studio's settings) when they were set.
 */
export class ProfileStore {
  private value: ProfileSettings | null = null;
  private problem: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly kv: ProfilesKv, private readonly now: () => number = Date.now) {}

  /**
   * The profiles. A stored set that no longer checks is never overwritten:
   * it is copied to PROFILES_BACKUP_KV_KEY and the defaults are used, not
   * saved, until the user saves (notice() says so meanwhile).
   */
  async get(): Promise<ProfileSettings> {
    if (this.value) return this.value;
    const stored = await this.kv.get<unknown>(PROFILES_KV_KEY).catch(() => undefined);
    const checked = stored !== undefined && stored !== null ? checkProfiles(stored) : null;
    if (checked?.ok) { this.value = checked.value; return this.value; }
    const old = await this.kv.get<Record<string, unknown>>(SETTINGS_KV_KEY).catch(() => undefined);
    const seeded = defaultProfiles({ fast: modelSetting(old?.askFastModel), strong: modelSetting(old?.askStrongModel) });
    if (checked) {
      await this.kv.set(PROFILES_BACKUP_KV_KEY, { at: this.now(), error: checked.error, value: stored }).catch(() => undefined);
      this.problem = `The saved profiles couldn't be read (${checked.error}). These are the defaults until you save; the saved ones are kept as a copy.`;
    } else {
      await this.kv.set(PROFILES_KV_KEY, seeded).catch(() => undefined);
    }
    this.value = seeded;
    return seeded;
  }

  /** Why the profiles shown are the defaults (the saved ones didn't check), or null. */
  notice(): string | null { return this.problem; }

  /** Saves the whole set, checked first; throws with the reason when it can't. */
  set(next: unknown): Promise<ProfileSettings> {
    const run = this.queue.then(async () => {
      const checked = checkProfiles(next);
      if (!checked.ok) throw new Error(checked.error);
      await this.kv.set(PROFILES_KV_KEY, checked.value);
      this.value = checked.value;
      this.problem = null;
      return checked.value;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Resets any profile pointing at a deleted Bot to "primary". Returns true if any profile changed. */
  async clearBot(botId: string): Promise<boolean> {
    const current = await this.get();
    if (!current.profiles.some((profile) => profile.bot === botId)) return false;
    await this.set({
      ...current,
      profiles: current.profiles.map((profile) => profile.bot === botId ? { ...profile, bot: "primary" } : profile),
    });
    return true;
  }
}
