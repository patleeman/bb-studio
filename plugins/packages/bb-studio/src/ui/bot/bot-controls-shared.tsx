// Shared Bot settings / controls helpers used by BotControls, BotInfoRows, and ProfileChanges:
// RPC action wrapper, check-in presets, status label, profile editor, skills list, and confirmation dialogs.
import { errorMessage, relativeTime } from "../../kit/format";
import { Badge, BAR_BUTTON, DANGER_BUTTON, GHOST_BUTTON, OUTLINE_BUTTON, openAppPath, PRIMARY_BUTTON } from "../../kit/app/index";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, Textarea } from "../../kit/ui/index";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { BotActivityView, BotLearningView, BotView, HeartbeatRun } from "../../contract";
import { memoryPath } from "../../memory/shared";
import { useCall, useLive, type Method, type RpcInput } from "../live";
import { HeartbeatFields, useHeartbeatForm } from "../ProjectLeads";
import { botProvider, colorForName, isBotShape } from "./BotAvatar";
import { BotFace } from "../../presence/ui/BotFace";
import { BOT_PATH, forBot, forgetBot } from "./selection";
import { formatModelName } from "../../model-names";

type Preset = "morning" | "evening" | "working" | "off";

/** Check-in presets (bot_checkin_preset): one schedule and one line in the always-on skill's Check-in section each. */
export const PRESETS: { id: Preset; label: string; hint: string }[] = [
  { id: "morning", label: "Morning brief", hint: "Weekdays 8:00" },
  { id: "evening", label: "Evening wrap-up", hint: "Weekdays 18:00" },
  { id: "working", label: "Every 2 hours while I'm working", hint: "Weekdays 9–17" },
  { id: "off", label: "Off", hint: "Only when you message" },
];

/** Which preset a schedule is, if any. */
export function presetOf(run: HeartbeatRun | null): Preset | null {
  if (!run?.enabled) return "off";
  if (run.cadence === "weekdays" && run.time === "08:00") return "morning";
  if (run.cadence === "weekdays" && run.time === "18:00") return "evening";
  if (run.cadence === "custom" && run.cron === "0 9-17/2 * * 1-5") return "working";
  return null;
}

const STATE_LABEL = { active: "Active", paused: "Paused", stopped: "Stopped" } as const;

/** Calls an RPC, refreshing the Bot after; errors show inline. bot_* calls act on `botId` when given. */
export function useAction(refresh: () => void, botId?: string) {
  const call = useCall();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async <M extends Extract<Method, `bot_${string}`>,>(method: M, input: RpcInput<M> = {} as RpcInput<M>) => {
    setBusy(method);
    setError(null);
    try {
      const result = await call(method, method.startsWith("bot_") && method !== "bot_create" ? forBot(botId, input) : input);
      refresh();
      return result;
    } catch (cause) {
      setError(errorMessage(cause));
      return null;
    } finally {
      setBusy(null);
    }
  };
  return { run, busy, error };
}

/** shape null: the emoji avatar. */
export type Profile = { name: string; shape: Exclude<RpcInput<"bot_set">["shape"], undefined>; color: string | null; role: string; emoji: string };

export type Sheet = "checkins" | "stop" | "archive" | "delete" | null;

/** The Bot's controls, shared by Controls and Info rows: RPCs, dialogs (Check-ins, Stop, Archive, Delete), and opening its Memory. */
export function useBotControls(view: BotView, refresh: () => void, running: number) {
  const bot = view.bot!;
  const { run, busy, error } = useAction(refresh, bot.id);
  const [sheet, setSheet] = useState<Sheet>(null);
  const profile: Profile = { name: bot.name, shape: isBotShape(bot.shape) ? bot.shape : null, color: bot.color ?? null, role: bot.role ?? "", emoji: bot.avatar };
  const saveProfile = (next: Profile) => {
    const input = {
      ...(next.name !== bot.name ? { name: next.name } : {}),
      ...(next.shape !== (bot.shape ?? null) ? { shape: next.shape } : {}),
      ...(next.emoji.trim() && next.emoji.trim() !== bot.avatar ? { avatar: next.emoji.trim() } : {}),
      ...(next.color && next.color !== bot.color ? { color: next.color } : {}),
      ...(next.role.trim() !== (bot.role ?? "") ? { role: next.role.trim() } : {}),
    };
    if (Object.keys(input).length) void run("bot_set", input);
  };
  const openMemory = async () => { openAppPath(memoryPath(bot.id)); };
  const archiveBot = async () => {
    const archived = await run("bot_archive", { botId: bot.id });
    if (!archived) return;
    forgetBot(bot.id);
    setSheet(null);
    openAppPath(BOT_PATH, { replace: true });
  };
  const removeBot = async () => {
    const removed = await run("bot_remove", { botId: bot.id });
    if (!removed) return;
    forgetBot(bot.id);
    setSheet(null);
    openAppPath(BOT_PATH, { replace: true });
  };
  const sheets = (
    <>
      {sheet === "checkins" ? (
        <CheckinsDialog run={view.run} busy={!!busy} onClose={() => setSheet(null)}
          onPreset={(preset) => { setSheet(null); void run("bot_checkin_preset", { preset }); }}
          onSave={(input) => { setSheet(null); void run("bot_set_run", input); }} />
      ) : null}
      {sheet === "stop" ? (
        <Dialog open onOpenChange={(open) => !open && setSheet(null)}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Stop {bot.name}?</DialogTitle>
              <DialogDescription>
                Its check-ins and automations turn off{running ? " and the threads it started stop" : ""}.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <button type="button" className={GHOST_BUTTON} onClick={() => setSheet(null)}>Cancel</button>
              <button type="button" className={DANGER_BUTTON} disabled={!!busy} onClick={() => { setSheet(null); void run("bot_stop"); }}>Stop</button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {sheet === "archive" ? (
        <Dialog open onOpenChange={(open) => { if (!open && busy !== "bot_archive") setSheet(null); }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Archive {bot.name}?</DialogTitle>
              <DialogDescription>
                Stops {bot.name} and hides it from the sidebar. Restore anytime.
              </DialogDescription>
            </DialogHeader>
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
            <DialogFooter>
              <button type="button" className={GHOST_BUTTON} disabled={busy === "bot_archive"} onClick={() => setSheet(null)}>Cancel</button>
              <button type="button" className={PRIMARY_BUTTON} data-testid="bot-archive-confirm" disabled={!!busy} onClick={() => void archiveBot()}>Archive</button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {sheet === "delete" ? (
        <Dialog open onOpenChange={(open) => { if (!open && busy !== "bot_remove") setSheet(null); }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Delete {bot.name}?</DialogTitle>
              <DialogDescription>
                Stops {bot.name}, archives its conversations in BB, and removes it from your Bot list. Library items are kept.
              </DialogDescription>
            </DialogHeader>
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
            <DialogFooter>
              <button type="button" className={GHOST_BUTTON} disabled={busy === "bot_remove"} onClick={() => setSheet(null)}>Cancel</button>
              <button type="button" className={DANGER_BUTTON} data-testid="bot-delete-confirm" disabled={!!busy} onClick={() => void removeBot()}>Delete Bot</button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
  return { bot, profile, run, busy, error, setSheet, openMemory, saveProfile, sheets };
}

/** Threads it started that are running now. */
export const runningCount = (activity: BotActivityView | null | undefined) => activity?.inProgress.filter((thread) => thread.relation === "started").length ?? 0;

export function statusLabel(run: HeartbeatRun | null, state: keyof typeof STATE_LABEL, running = 0): string {
  if (state !== "active") return STATE_LABEL[state];
  if (running) return `Working on ${running} thread${running === 1 ? "" : "s"}`;
  if (!run?.enabled) return "Idle";
  const cadence = run.cadence === "custom" ? "on a schedule" : run.cadence.replace(/^every(\d+)(minutes|hours)$/, "every $1 $2").replace(/^every(\w)/, "every $1");
  return `Checks in ${cadence}${run.time && /daily|weekdays|weekly/.test(run.cadence) ? ` at ${run.time}` : ""}`;
}

/** Check-ins: a preset in one click (Morning brief, Evening wrap-up, Every 2 hours, Off), or a custom schedule. */
function CheckinsDialog({ run, busy, onClose, onPreset, onSave }: { run: HeartbeatRun | null; busy: boolean; onClose(): void; onPreset(preset: Preset): void; onSave(input: RpcInput<"bot_set_run">): void }) {
  const form = useHeartbeatForm(run);
  const current = presetOf(run);
  const [custom, setCustom] = useState(current === null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Check-ins</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-1" role="radiogroup" aria-label="Check-in preset">
          {PRESETS.map((preset) => (
            <button key={preset.id} type="button" role="radio" aria-checked={current === preset.id} disabled={busy} onClick={() => onPreset(preset.id)}
              className="flex items-center gap-3 rounded-lg border border-border px-3 py-2.5 text-left text-sm hover:bg-state-hover aria-checked:border-foreground/40 aria-checked:bg-state-active">
              <span className="min-w-0 flex-1 font-medium">{preset.label}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{preset.hint}</span>
              {current === preset.id ? <Icon name="Check" className="size-4 shrink-0" /> : null}
            </button>
          ))}
          <button type="button" aria-expanded={custom} className="mt-2 flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground" onClick={() => setCustom(!custom)}>
            <Icon name={custom ? "ChevronDown" : "ChevronRight"} className="size-3.5" />Custom schedule
          </button>
        </div>
        {custom ? <div className="flex flex-col gap-3 text-sm"><HeartbeatFields form={form} disabled={busy} needs={null} /></div> : null}
        <DialogFooter>
          <button type="button" className={GHOST_BUTTON} onClick={onClose}>{custom ? "Cancel" : "Done"}</button>
          {custom ? <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={() => onSave(form.input())}>Save</button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The head of Bot settings: presence, name, status and description, with Edit and
 * `actions` on the name's row. Edit or the name opens the inline editor.
 * `children` (Profile changes) sit under the description.
 */
export function BotProfileEditor({ bot, value, status, statusDot, busy, onSave, actions, children }: {
  bot: NonNullable<BotView["bot"]>;
  value: Profile;
  status: string;
  statusDot: string;
  busy: boolean;
  onSave(next: Profile): void;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const [draft, setDraft] = useState<Profile>({ ...value, color: value.color ?? colorForName(value.name) });
  const [editing, setEditing] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    setDraft({ ...value, color: value.color ?? colorForName(value.name) });
  }, [bot.id, value.name, value.shape, value.color, value.role, value.emoji]);
  useEffect(() => {
    if (editing) {
      wasEditing.current = true;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        setDraft({ ...value, color: value.color ?? colorForName(value.name) });
        setEditing(false);
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }
    if (wasEditing.current) {
      wasEditing.current = false;
      editButton.current?.focus();
    }
  }, [editing, bot.id, value.name, value.shape, value.color, value.role, value.emoji]);
  const patch = (next: Partial<Profile>) => setDraft((current) => ({ ...current, ...next }));
  const freshDraft = () => ({ ...value, color: value.color ?? colorForName(value.name) });
  const openEditor = () => { setDraft(freshDraft()); setEditing(true); };
  const cancel = () => { setDraft(freshDraft()); setEditing(false); };
  const initialColor = value.color ?? colorForName(value.name);
  const changed = draft.name.trim() !== value.name || draft.shape !== value.shape || draft.color !== initialColor || draft.role !== value.role || draft.emoji.trim() !== value.emoji;
  const save = () => {
    if (!draft.name.trim() || !changed) return;
    onSave({ ...draft, name: draft.name.trim(), emoji: draft.emoji.trim() || value.emoji });
    setEditing(false);
  };
  return (
    <section aria-label="Profile" className="mx-4 flex flex-col gap-3 pt-5 pb-4" data-testid="bot-profile-section">
      {editing ? (
        <div id="bot-profile-editor" className="flex flex-col gap-2.5">
          <header className="flex items-start gap-3">
            <BotFace botId={bot.id} size={44} provider={botProvider(bot)} />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium">Name</span>
                <Input autoFocus aria-label="Bot name" value={draft.name} maxLength={60} onChange={(event) => patch({ name: event.target.value })} />
              </label>
              <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-testid="bot-info-status">
                <span className={`size-1.5 shrink-0 rounded-full ${statusDot}`} aria-hidden />
                <span className="truncate">{status}</span>
              </span>
            </div>
          </header>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs font-medium">Description</span>
            <Textarea aria-label="Description" rows={2} maxLength={400} placeholder="You are my chief of staff." value={draft.role} onChange={(event) => patch({ role: event.target.value })} />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className={GHOST_BUTTON} onClick={cancel}>Cancel</button>
            <button type="button" className={PRIMARY_BUTTON} disabled={busy || !draft.name.trim() || !changed} onClick={save}>Save profile</button>
          </div>
        </div>
      ) : (
        <>
          <header className="flex items-center gap-3">
            <BotFace botId={bot.id} size={44} provider={botProvider(bot)} />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <h2 className="min-w-0">
                <button type="button" aria-label={`Edit ${bot.name} profile`} aria-expanded={false} onClick={openEditor}
                  className="block max-w-full truncate rounded-sm text-left text-base leading-tight font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground">
                  {bot.name}
                </button>
              </h2>
              <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-testid="bot-info-status">
                <span className={`size-1.5 shrink-0 rounded-full ${statusDot}`} aria-hidden />
                <span className="truncate">{status}</span>
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-0.5 self-start">
              <button ref={editButton} type="button" aria-label="Edit profile" title="Edit profile" aria-expanded={false} onClick={openEditor} className={BAR_BUTTON}>
                <Icon name="Edit" aria-hidden />Edit
              </button>
              {actions}
            </div>
          </header>
          <p className={`whitespace-pre-wrap break-words text-sm ${value.role.trim() ? "text-foreground/90" : "text-muted-foreground"}`}>
            {value.role.trim() ? value.role : "No description."}
          </p>
        </>
      )}
      {children}
    </section>
  );
}

/** The Bot's own skills: only its thread loads them. Share moves one into BB's user skills, for every agent. */
export function SkillsList({ botId }: { botId: string }) {
  const skills = useLive("bot_skills", { botId }, { pollMs: 30_000 });
  const learning = useLive("bot_learning", { botId }, { pollMs: 30_000 });
  const refresh = () => { skills.refresh(); learning.refresh(); };
  const { run, busy, error } = useAction(refresh, botId);
  const [showArchived, setShowArchived] = useState(false);
  const all = skills.data?.skills ?? [];
  const list = all.filter((skill) => skill.state !== "archived");
  const archived = all.filter((skill) => skill.state === "archived");
  return (
    <div className="flex flex-col gap-2">
      {learning.data ? <LearnSettings value={learning.data} busy={!!busy} run={run} /> : null}
      {!list.length ? <p className="text-sm text-muted-foreground/70">{skills.loading && !skills.data ? "Loading…" : "No skills yet"}</p> : (
        <ul className="flex flex-col divide-y divide-border">
          {list.map((skill) => (
            <li key={skill.name} className="flex min-w-0 items-center gap-1 py-1.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{skill.name}{skill.state === "stale" ? <span className="ml-1.5 text-xs font-normal text-muted-foreground" title="Not used for 30 days; archived after 90">stale</span> : null}</span>
                <span className="block truncate text-xs text-muted-foreground">{skill.description}</span>
              </span>
              <button type="button" className={GHOST_BUTTON} disabled={!!busy} aria-pressed={!!skill.pinned} aria-label={`${skill.pinned ? "Unpin" : "Pin"} ${skill.name}`} title={skill.pinned ? "Unpin" : "Pin"} onClick={() => void run("bot_skill_pin", { name: skill.name, pinned: !skill.pinned })}>
                <Icon name={skill.pinned ? "PinOff" : "Pin"} className="size-3.5" />
              </button>
              <button type="button" className={GHOST_BUTTON} disabled={!!busy} onClick={() => void run("bot_skill_share", { name: skill.name })}>Share</button>
              <button type="button" className={GHOST_BUTTON} disabled={!!busy} aria-label={`Delete ${skill.name}`} onClick={() => { if (confirm(`Delete the skill ${skill.name}?`)) void run("bot_skill_delete", { name: skill.name }); }}>Delete</button>
            </li>
          ))}
        </ul>
      )}
      {archived.length ? (
        <div className="flex flex-col gap-1">
          <button type="button" aria-expanded={showArchived} className="flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowArchived(!showArchived)}>
            <Icon name={showArchived ? "ChevronDown" : "ChevronRight"} className="size-3.5" />Archived ({archived.length})
          </button>
          {showArchived ? (
            <ul className="flex flex-col divide-y divide-border">
              {archived.map((skill) => (
                <li key={skill.name} className="flex min-w-0 items-center gap-1 py-1.5 text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">{skill.name}</span>
                  <button type="button" className={GHOST_BUTTON} disabled={!!busy} onClick={() => void run("bot_skill_restore", { name: skill.name })}>Restore</button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <SkillHistory botId={botId} onRevert={refresh} />
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

/**
 * Skill history, collapsed: every saved version newest first (deleted skills
 * too, so a mistaken delete can be undone), each opening to its diff, its
 * review warnings (advice only) and Revert.
 */
function SkillHistory({ botId, onRevert }: { botId: string; onRevert(): void }) {
  const [cursors, setCursors] = useState<number[]>([]);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<number | null>(null);
  const history = useLive("bot_skill_history", { botId, ...(cursors.length ? { before: cursors[cursors.length - 1] } : {}) }, { pollMs: 30_000 });
  const { run, busy, error } = useAction(() => { history.refresh(); onRevert(); }, botId);
  const versions = history.data?.versions ?? [];
  return (
    <div className="flex flex-col" aria-label="Skill history">
      <button type="button" aria-expanded={open} aria-controls="bot-skill-history" onClick={() => setOpen(!open)}
        className="-ml-1 flex h-7 items-center gap-1 self-start rounded-md pr-1.5 pl-0.5 text-xs text-muted-foreground hover:text-foreground">
        <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3.5" aria-hidden />Skill history
      </button>
      <div id="bot-skill-history" hidden={!open} className="flex flex-col gap-1.5 pt-1">
        {versions.length ? (
          <ul className="flex flex-col divide-y divide-border border-y border-border">
            {versions.map((version) => {
              const expanded = shown === version.id;
              return (
                <li key={version.id} data-skill-version={version.id} className="flex flex-col">
                  <button type="button" aria-expanded={expanded} onClick={() => setShown(expanded ? null : version.id)} className="flex min-h-9 min-w-0 items-center gap-2 py-1 text-left text-sm">
                    <Icon name={expanded ? "ChevronDown" : "ChevronRight"} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 truncate font-medium">{version.name}</span>
                    {version.body === null ? <Badge label="Deleted" /> : null}
                    {version.warnings.length ? <Badge label={version.warnings.length === 1 ? "1 warning" : `${version.warnings.length} warnings`} tone="warning" /> : null}
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">{relativeTime(version.at)}</span>
                  </button>
                  <div hidden={!expanded} className="flex flex-col gap-2 pb-2.5 pl-5.5">
                    <pre className="max-h-48 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
                      {version.diff.split("\n").map((line, index) => <Fragment key={index}>{index ? "\n" : ""}<span className={line.startsWith("+") ? "text-success" : line.startsWith("-") ? "text-destructive" : "text-muted-foreground"}>{line}</span></Fragment>)}
                    </pre>
                    {version.warnings.length ? (
                      <ul className="flex flex-col gap-1 text-xs">
                        {version.warnings.map((warning, index) => <li key={index} className="flex items-start gap-1.5"><Icon name="AlertTriangle" className="mt-px size-3.5 shrink-0 text-warning" aria-hidden /><span>{warning}</span></li>)}
                      </ul>
                    ) : null}
                    <button type="button" className={`${OUTLINE_BUTTON} self-start`} disabled={!!busy} aria-label={`Revert ${version.name} to version ${version.id}`} onClick={() => void run("bot_skill_revert", { versionId: version.id })}><Icon name="RotateCcw" />Revert</button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : <p className="text-xs text-muted-foreground">{history.loading && !history.data ? "Loading…" : history.error ?? "No saved versions yet."}</p>}
        {cursors.length || versions.length === 50 ? (
          <div className="flex gap-1">
            {cursors.length ? <button type="button" className={GHOST_BUTTON} onClick={() => setCursors(cursors.slice(0, -1))}>Newer versions</button> : null}
            {versions.length === 50 ? <button type="button" className={GHOST_BUTTON} onClick={() => setCursors([...cursors, versions[49]!.id])}>Older versions</button> : null}
          </div>
        ) : null}
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      </div>
    </div>
  );
}

export function modelLabel(value: Pick<BotLearningView, "modelNames">, model: string): string {
  return value.modelNames?.[model] ?? formatModelName(model);
}

/** Learn from work: the review's switch (daily and on archive), its model and the last result. */
function LearnSettings({ value, busy, run }: { value: BotLearningView; busy: boolean; run<M extends Extract<Method, `bot_${string}`>>(method: M, input?: RpcInput<M>): Promise<unknown> }) {
  const status = value.reviewing ? "Reviewing now…" : value.lastReview ? `${value.lastReview.result} · ${relativeTime(value.lastReview.at)}` : "No review yet";
  return (
    <div className="flex flex-col gap-1.5 rounded-md bg-muted/40 p-2 text-xs" aria-label="Learn from work">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={value.enabled} disabled={busy} aria-label="Learn from work" onChange={(event) => void run("bot_learning_set", { enabled: event.target.checked })} />
        <span className="font-medium text-foreground">Learn from work</span>
        {value.enabled ? <span className="text-muted-foreground">Daily + on archive</span> : null}
      </label>
      {value.enabled ? (
        <>
          <span className="flex items-center gap-1 text-muted-foreground">
            <span className="min-w-0 flex-1 truncate" aria-label="Last review">{status}</span>
            <button type="button" className={GHOST_BUTTON} disabled={busy || value.reviewing} onClick={() => void run("bot_learning_review")}>Run now</button>
          </span>
          <label className="flex items-center gap-2 text-muted-foreground">Review model
            <select aria-label="Review model" className="min-w-0 flex-1 rounded border border-border bg-transparent px-1" value={value.reviewModel ?? ""} disabled={busy} onChange={(event) => void run("bot_learning_set", { reviewModel: event.target.value || null })}>
              <option value="">Cheapest{value.defaultModel ? ` (${modelLabel(value, value.defaultModel)})` : ""}</option>
              {value.models.map((model) => <option key={model} value={model}>{modelLabel(value, model)}</option>)}
            </select>
          </label>
        </>
      ) : null}
      <label className="flex items-center gap-2 text-muted-foreground">
        <input type="checkbox" checked={value.consolidate} disabled={busy} onChange={(event) => void run("bot_learning_set", { consolidate: event.target.checked })} />Curator merges overlapping skills
      </label>
    </div>
  );
}
