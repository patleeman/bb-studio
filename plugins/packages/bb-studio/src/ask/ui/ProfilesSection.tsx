// Settings › Profiles (design 7d): what a new chat starts with. One card per
// profile (name, icon, its line on the New page, model, web search, whether
// it can change things, Bot persona, workspace, sidebar, and where an Instant
// chat of it hands off to), New profile, which profile New opens with (BB's
// Mod+N, the sidebar's New row), and the Next profile keys.
// Every change saves the whole set (profiles.set), which checks it first.
import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../kit/ui/index";
import { Card, CommitField, Row, Switch } from "../../settings/ui/controls";
import { useLive } from "../../ui/live";
import { useProfiles } from "./use-profiles";
import { NEXT_PROFILE_COMMAND_KEY, NEXT_PROFILE_KEY } from "./new-page";
import { useNewConversationKey } from "../../ui/new-conversation-key";
import { CHANGES_LABELS, HAND_OFF_KEYS, isReadOnly, newProfileId, PROFILE_CHANGES, type Profile, type ProfileChanges, type ProfileModel } from "../profiles";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const HAND_OFF = isMac ? HAND_OFF_KEYS : "Ctrl+Alt+↵";

/** The model as the select names it: "auto", "bot", or "fixed:<provider>/<model>". */
export function modelKey(model: ProfileModel): string {
  return model.kind === "fixed" ? `fixed:${model.providerId}/${model.model}` : model.kind;
}

export function modelFromKey(key: string, previous: ProfileModel): ProfileModel {
  if (key === "auto") return previous.kind === "auto" ? previous : { kind: "auto", fast: "", strong: "" };
  if (key === "bot") return { kind: "bot" };
  const [providerId, ...rest] = key.slice("fixed:".length).split("/");
  return { kind: "fixed", providerId: providerId ?? "", model: rest.join("/"), reasoningLevel: null };
}

type Catalog = { models: { providerId: string; model: string; label: string }[]; bots: { id: string; name: string }[] };

/** One choice per line of the model select, for this profile: Codex only while it can't change things. */
export function modelChoices(profile: Pick<Profile, "changes">, catalog: Catalog): { value: string; label: string }[] {
  const readOnly = isReadOnly(profile);
  const fixed = catalog.models.filter((each) => !readOnly || each.providerId === "codex").map((each) => ({ value: `fixed:${each.providerId}/${each.model}`, label: each.label }));
  return [readOnly ? { value: "auto", label: "Auto (quick facts / reasoning)" } : { value: "bot", label: "The Bot's default model" }, ...fixed];
}

/** The select's stand-in for "" (a tier's default, no hand-off): a Radix select item can't have an empty value. */
const EMPTY = "__none";
const toItem = (value: string) => (value === "" ? EMPTY : value);
const fromItem = (value: string) => (value === EMPTY ? "" : value);

function Choice({ label, value, options, onChange, disabled, testId }: { label: string; value: string; options: readonly { value: string; label: string }[]; onChange(next: string): void; disabled?: boolean; testId?: string }) {
  const shown = options.some((each) => each.value === value) ? options : [{ value, label: value }, ...options];
  return (
    <Select value={toItem(value)} disabled={disabled} onValueChange={(next) => onChange(fromItem(next))}>
      <SelectTrigger aria-label={label} data-testid={testId} className="h-8 w-56 text-sm"><SelectValue /></SelectTrigger>
      <SelectContent>{shown.map((each) => <SelectItem key={each.value} value={toItem(each.value)}>{each.label}</SelectItem>)}</SelectContent>
    </Select>
  );
}

function ProfileCard({ profile, all, catalog, isDefault, onChange, onDelete }: {
  profile: Profile; all: readonly Profile[]; catalog: Catalog; isDefault: boolean;
  onChange(next: Profile): Promise<void>; onDelete: (() => void) | null;
}) {
  const readOnly = isReadOnly(profile);
  const set = (patch: Partial<Profile>) => onChange({ ...profile, ...patch }).catch(() => {});
  const codex = catalog.models.filter((each) => each.providerId === "codex").map((each) => ({ value: `codex/${each.model}`, label: each.label }));
  const tierChoices = [{ value: "", label: "Default (GPT-6 Luna)" }, ...codex];
  const bots = [{ value: "none", label: "None" }, { value: "primary", label: catalog.bots[0] ? `${catalog.bots[0].name} (your Bot)` : "Your Bot" }, ...catalog.bots.slice(1).map((each) => ({ value: each.id, label: each.name }))];
  const targets = [{ value: "", label: "—" }, ...all.filter((each) => each.id !== profile.id && !isReadOnly(each)).map((each) => ({ value: each.id, label: `${each.icon} ${each.name}` }))];
  return (
    <section data-testid="profile-card" data-profile-id={profile.id} aria-label={profile.name} className="min-w-0">
      <Card className={isDefault ? "border-warning/50" : undefined}>
        <div className="flex items-center gap-2.5 px-4 py-3">
          <span aria-hidden className="text-base text-warning">{profile.icon}</span>
          <b className="text-[15px] font-semibold text-foreground">{profile.name}</b>
          {isDefault ? <span data-testid="profile-default" className="ml-auto rounded-full border border-warning/50 px-2 text-[11.5px] text-warning">Default for New</span> : null}
          {onDelete ? <Button type="button" size="sm" variant="ghost" className={isDefault ? "" : "ml-auto"} onClick={onDelete} data-testid="profile-delete">Delete</Button> : null}
        </div>
        <Row label="Name"><CommitField label={`${profile.name}: name`} value={profile.name} className="w-56" onCommit={(name) => onChange({ ...profile, name })} /></Row>
        <Row label="Icon"><CommitField label={`${profile.name}: icon`} value={profile.icon} className="w-16" onCommit={(icon) => onChange({ ...profile, icon })} /></Row>
        <Row label="Line on the New page"><CommitField label={`${profile.name}: description`} value={profile.description} className="w-56" onCommit={(description) => onChange({ ...profile, description })} /></Row>
        <Row label="Model">
          <Choice label={`${profile.name}: model`} testId="profile-model" value={modelKey(profile.model)} options={modelChoices(profile, catalog)} onChange={(key) => void set({ model: modelFromKey(key, profile.model) })} />
        </Row>
        {profile.model.kind === "auto" ? <>
          <Row label="Quick facts" indent><Choice label={`${profile.name}: quick facts model`} value={profile.model.fast} options={tierChoices} onChange={(fast) => void set({ model: { ...profile.model as Extract<ProfileModel, { kind: "auto" }>, fast } })} /></Row>
          <Row label="Reasoning" indent><Choice label={`${profile.name}: reasoning model`} value={profile.model.strong} options={tierChoices} onChange={(strong) => void set({ model: { ...profile.model as Extract<ProfileModel, { kind: "auto" }>, strong } })} /></Row>
        </> : null}
        <Row label="Web search"><Switch label={`${profile.name}: web search`} checked={profile.webSearch} onChange={(webSearch) => void set({ webSearch })} /></Row>
        <Row label="Can change things" description={readOnly ? "Off: it only reads, on Codex's read-only sandbox." : undefined}>
          <Choice label={`${profile.name}: can change things`} testId="profile-changes" value={profile.changes} options={PROFILE_CHANGES.map((mode) => ({ value: mode, label: CHANGES_LABELS[mode] }))}
            onChange={(changes) => {
              const next = changes as ProfileChanges;
              const nowReadOnly = next === "off";
              // Read-only runs on Codex with no Bot or workspace; leaving it starts on the Bot's model.
              const model: ProfileModel = nowReadOnly ? (profile.model.kind === "fixed" && profile.model.providerId === "codex" ? profile.model : { kind: "auto", fast: "", strong: "" }) : profile.model.kind === "auto" ? { kind: "bot" } : profile.model;
              void set({ changes: next, model, ...(nowReadOnly ? { bot: "none", workspace: "none", inSidebar: false } : { bot: profile.bot === "none" ? "primary" : profile.bot, inSidebar: true }) });
            }} />
        </Row>
        <Row label="Bot persona" description={readOnly ? "A read-only chat has no persona." : undefined}>
          <Choice label={`${profile.name}: Bot persona`} value={profile.bot} disabled={readOnly} options={bots} onChange={(bot) => void set({ bot, ...(bot === "none" && profile.model.kind === "bot" ? { workspace: "none" } : {}) })} />
        </Row>
        <Row label="Workspace">
          <Choice label={`${profile.name}: workspace`} value={profile.workspace} disabled={readOnly || profile.bot === "none"}
            options={[{ value: "none", label: "None (personal workspace)" }, { value: "bot", label: "The Bot's project" }]} onChange={(workspace) => void set({ workspace: workspace === "bot" ? "bot" : "none" })} />
        </Row>
        <Row label="Shows in sidebar" description={readOnly ? "Instant chats list on the New page." : profile.bot === "none" ? "In BB's thread list." : "A conversation of the Bot."}>
          <Switch label={`${profile.name}: shows in sidebar`} checked={profile.inSidebar} disabled onChange={() => {}} />
        </Row>
        <Row label="Hand off to" description={readOnly ? "Where Hand off to thread takes a chat." : undefined}>
          <Choice label={`${profile.name}: hand off to`} testId="profile-handoff" value={profile.handOffTo ?? ""} disabled={!readOnly} options={targets} onChange={(handOffTo) => void set({ handOffTo: handOffTo || null })} />
        </Row>
      </Card>
    </section>
  );
}

export function ProfilesSection() {
  const { value, error, notice, save } = useProfiles();
  const newKey = useNewConversationKey();
  const opensWith = newKey ? `${newKey} opens New with` : "New opens with";
  const catalog = useLive("profiles.catalog", {}, { pollMs: 0 }).data ?? { models: [], bots: [] };
  if (!value) return <Card><p role={error ? "alert" : "status"} className={error ? "px-4 py-3 text-sm text-destructive" : "px-4 py-3 text-sm text-muted-foreground"}>{error ?? "Loading profiles…"}</p></Card>;
  const replace = (next: Profile) => save({ ...value, profiles: value.profiles.map((each) => each.id === next.id ? next : each) });
  const add = () => {
    const id = newProfileId(value.profiles.map((each) => each.id));
    void save({ ...value, profiles: [...value.profiles, { id, name: "New profile", icon: "◇", description: "", model: { kind: "bot" }, webSearch: true, changes: "default", bot: "primary", workspace: "bot", inSidebar: true, handOffTo: null }] }).catch(() => {});
  };
  const remove = (id: string) => void save({ ...value, profiles: value.profiles.filter((each) => each.id !== id), newDefault: value.newDefault === id ? value.profiles.find((each) => each.id !== id)?.id ?? value.newDefault : value.newDefault }).catch(() => {});
  return (
    <div data-testid="studio-settings-profiles" className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">What a new chat starts with. Pick one in the composer on the New page.</p>
      {notice ? <p role="status" data-testid="profiles-notice" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">{notice}</p> : null}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <div className="grid gap-3 lg:grid-cols-2">
        {value.profiles.map((profile) => (
          <ProfileCard key={profile.id} profile={profile} all={value.profiles} catalog={catalog} isDefault={value.newDefault === profile.id}
            onChange={replace} onDelete={value.profiles.length > 1 ? () => remove(profile.id) : null} />
        ))}
      </div>
      <Button type="button" variant="outline" className="border-dashed" onClick={add} data-testid="profile-new" disabled={value.profiles.length >= 12}>＋ New profile</Button>
      <Card>
        <Row label={opensWith} testId="profile-new-default">
          <Choice label={opensWith} value={value.newDefault} options={value.profiles.map((each) => ({ value: each.id, label: `${each.icon} ${each.name}` }))} onChange={(newDefault) => void save({ ...value, newDefault }).catch(() => {})} />
        </Row>
        <Row label="Hand off shortcut" description="Change it under Keyboard shortcuts: Studio: Hand off to thread."><kbd className="rounded border border-border px-1.5 font-sans text-xs text-muted-foreground">{HAND_OFF}</kbd></Row>
        <Row label="Next profile shortcut" description={`In the New page's composer. ${NEXT_PROFILE_COMMAND_KEY} works anywhere on New; change it under Keyboard shortcuts: Studio: Next profile.`}><kbd className="rounded border border-border px-1.5 font-sans text-xs text-muted-foreground">{NEXT_PROFILE_KEY}</kbd></Row>
      </Card>
    </div>
  );
}
