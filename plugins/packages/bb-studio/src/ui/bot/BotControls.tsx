// A Bot's Controls (bot/<botId>/controls): every setting, off the main page,
// with a back link to it. Its state comes first, under the title: Pause, or
// Resume while paused or stopped, and Stop. Section links on the left: Profile (with Profile
// changes and Revert), Main conversation (MainPicker.tsx: pick any of its
// conversations, or start a new Main), Model (Choose a model… when its Main has none), Memory, Skills (with Learn from work and its
// history), Check-ins, Attention (the primary Bot's Todos: daily budget and
// quiet hours), Prompt cache (the only place tokens and cost show) and
// Maintenance (the switch, rules and history). An external Bot has no
// Memory page, skills or maintenance here: Profile, Model and Check-ins.
// The components are the ones Bot info always had, moved here.
import { DANGER_BUTTON, GHOST_BUTTON, OUTLINE_BUTTON, PRIMARY_BUTTON, openAppPath } from "../../kit/app/index";
import { Icon } from "../../kit/ui/index";
import { useEffect, useState, type ReactNode } from "react";
import type { BotView } from "../../contract";
import { externalName } from "../../external-providers";
import { formatModelName } from "../../model-names";
import { useLive } from "../live";
import { BotFace } from "../../presence/ui/BotFace";
import { botProvider } from "./BotAvatar";
import { BotProfileEditor, PRESETS, presetOf, runningCount, SkillsList, statusLabel, useBotControls } from "./BotHome";
import { SwitchModelDialog } from "./BotModel";
import { DefaultModelDialog } from "./DefaultModel";
import { MainPicker } from "./MainPicker";
import { ProfileChanges } from "./ProfileChanges";
import { BotCacheSection } from "./BotCache";
import { BotMaintenance } from "./BotMaintenance";
import { BotAttention } from "./BotAttention";
import { botPath } from "./selection";
import { skillsPagePath } from "../skills/paths";
import { PageBar } from "../page-bar";
import { resumeWord } from "./bot-state";
import { botStatusText } from "./BotInfoRows";

const STATE_DOT = { active: "bg-success", paused: "bg-warning", stopped: "bg-muted-foreground/50" } as const;
type Section = { id: string; label: string };

/** The sections an internal Bot has, and the three an external one keeps. Attention is the primary Bot's (Todos are its). */
export function controlSections(external: boolean, primary = false): Section[] {
  const all: Section[] = [
    { id: "profile", label: "Profile" }, { id: "main", label: "Main conversation" }, { id: "model", label: "Model" }, { id: "memory", label: "Memory" }, { id: "skills", label: "Skills" },
    { id: "checkins", label: "Check-ins" }, { id: "attention", label: "Attention" }, { id: "cache", label: "Prompt cache" }, { id: "maintenance", label: "Maintenance" },
    { id: "status", label: "Bot controls" },
  ];
  if (external) return all.filter((each) => ["profile", "main", "model", "checkins", "status"].includes(each.id));
  return primary ? all : all.filter((each) => each.id !== "attention");
}

/** What its check-ins are, in words: a preset's name and when, or Off. */
export function checkinWords(run: BotView["run"]): string {
  const preset = presetOf(run);
  if (preset === "off") return "Off";
  if (preset) { const found = PRESETS.find((each) => each.id === preset)!; return `${found.label}, ${found.hint.replace(/^Weekdays /, "weekdays at ").replace("9–17", "9 AM to 5 PM")}`; }
  return statusLabel(run, "active").replace(/^Checks in /, "Custom: ");
}

export function runsOn(bot: Pick<NonNullable<BotView["bot"]>, "kind" | "providerId" | "model" | "modelName">): string {
  const model = bot.model ? bot.modelName || formatModelName(bot.model) : null;
  if (bot.kind === "external") return `${externalName(bot.providerId)}${model ? ` · ${model}` : ""}`;
  return model ?? "No model yet: choose one";
}

export function BotControls({ view, refresh }: { view: BotView; refresh(): void }) {
  const activity = useLive("bot_activity", { botId: view.bot!.id }, { pollMs: 30_000 });
  const running = runningCount(activity.data);
  const { bot, profile, run, busy, error, setSheet, openMemory, saveProfile, sheets } = useBotControls(view, refresh, running);
  const [switching, setSwitching] = useState(false);
  const [pickingDefault, setPickingDefault] = useState(false);
  const external = bot.kind === "external";
  const primary = !!bot.primary;
  const isArchived = bot.archivedAt != null;
  const statusDot = isArchived ? "bg-muted-foreground/50" : STATE_DOT[bot.state];
  const sections = controlSections(external, primary);
  const [current, setCurrent] = useState(sections[0]!.id);
  const go = (id: string) => { setCurrent(id); document.getElementById(`controls-${id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }); };
  // A link to a section (controls#maintenance) opens on it.
  useEffect(() => {
    const id = window.location.hash.replace(/^#/, "");
    if (!sections.some((each) => each.id === id)) return;
    setCurrent(id);
    requestAnimationFrame(() => document.getElementById(`controls-${id}`)?.scrollIntoView({ block: "start" }));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="flex flex-col pb-12" aria-label={`Bot settings · ${bot.name}`} data-testid="bot-controls-page">
      <PageBar title="Bot settings" detail={bot.name} />
      <button type="button" className="flex items-center gap-1.5 self-start pt-6 text-sm text-muted-foreground hover:text-foreground" onClick={() => openAppPath(botPath(bot.id))}>
        <Icon name="ArrowLeft" className="size-3.5" aria-hidden />{bot.name}
      </button>
      <div className="flex flex-wrap items-center gap-3 pt-3 pb-6" data-testid="bot-controls-header">
        <h1 className="flex items-center gap-3 text-xl font-semibold">
          <BotFace botId={bot.id} size={30} provider={botProvider(bot)} />Bot settings
        </h1>
        <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground" data-testid="bot-header-status">
          <span className={`size-2 shrink-0 rounded-full ${statusDot}`} aria-hidden />{botStatusText(bot)}
        </span>
      </div>
      {error ? <p role="alert" className="pb-2 text-xs text-destructive">{error}</p> : null}
      <div className="flex items-start gap-10">
        <nav aria-label="Bot settings sections" className="sticky top-4 hidden w-44 shrink-0 flex-col gap-0.5 @3xl/page:flex">
          {sections.map((section) => (
            <button key={section.id} type="button" aria-current={current === section.id ? "true" : undefined} onClick={() => go(section.id)}
              className="h-8 rounded-md px-2.5 text-left text-sm text-muted-foreground hover:bg-state-hover hover:text-foreground aria-[current]:bg-state-active aria-[current]:text-foreground">{section.label}</button>
          ))}
        </nav>
        <div className="flex min-w-0 max-w-2xl flex-1 flex-col divide-y divide-border">
          <Part id="profile" title="Profile">
            {/* The profile editor brings its own Edit; its margins are the section's. */}
            <div className="-mt-3 [&>section]:mx-0 [&>section]:pt-0">
              <BotProfileEditor bot={bot} value={profile} status={statusLabel(view.run, bot.state, running)} statusDot={STATE_DOT[bot.state]} busy={!!busy}
                onSave={saveProfile}>
                <ProfileChanges botId={bot.id} onChanged={refresh} />
              </BotProfileEditor>
            </div>
          </Part>
          <Part id="main" title="Main conversation">
            <div className="flex min-h-9 items-start gap-4 text-sm">
              <span className="w-36 shrink-0 pt-1.5 text-muted-foreground">Main</span>
              <div className="min-w-0 flex-1"><MainPicker botId={bot.id} botName={bot.name} mainThreadId={bot.threadId} disabled={!!busy} onChanged={refresh} /></div>
            </div>
          </Part>
          <Part id="model" title="Model">
            <Row label="Runs on" value={runsOn(bot)}
              action={bot.threadId && bot.providerId && bot.model ? <button type="button" className={OUTLINE_BUTTON} disabled={!!busy} onClick={() => setSwitching(true)}>Switch model…</button> : <button type="button" className={OUTLINE_BUTTON} disabled={!!busy} onClick={() => setPickingDefault(true)}>Choose a model…</button>} />
          </Part>
          {external ? null : (
            <Part id="memory" title="Memory">
              <Row label="Memory page" action={<button type="button" className={OUTLINE_BUTTON} aria-label="Open memory" onClick={() => void openMemory()}>Open<Icon name="ArrowUpRight" /></button>} />
            </Part>
          )}
          {external ? null : (
            <Part id="skills" title="Skills">
              <Row label="Skills page" action={<button type="button" className={OUTLINE_BUTTON} aria-label="Open skills" onClick={() => openAppPath(`/plugins/studio/studio/${skillsPagePath(bot.id)}`)}>Open<Icon name="ArrowUpRight" /></button>} />
              <div className="text-sm"><SkillsList botId={bot.id} /></div>
            </Part>
          )}
          <Part id="checkins" title="Check-ins">
            <Row label="Preset" value={checkinWords(view.run)} action={bot.state === "active" ? <button type="button" className={OUTLINE_BUTTON} onClick={() => setSheet("checkins")}>Change…</button> : null} />
          </Part>
          {external || !primary ? null : (
            <Part id="attention" title="Attention">
              <BotAttention botName={bot.name} />
            </Part>
          )}
          {external ? null : (
            <Part id="cache" title="Prompt cache">
              <div className="[&>section]:mx-0 [&>section]:mt-0">
                {bot.threadId ? <BotCacheSection botId={bot.id} threadId={bot.threadId} heading={false} /> : <p className="text-sm text-muted-foreground">No chat</p>}
              </div>
            </Part>
          )}
          {external ? null : (
            <Part id="maintenance" title="Maintenance">
              <div className="[&>section]:px-0 [&>section]:pt-0"><BotMaintenance botId={bot.id} heading={false} /></div>
            </Part>
          )}
          <Part id="status" title="Bot controls">
            <div role="group" aria-label={`${bot.name} state`} data-testid="bot-state-controls" className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground" data-testid="bot-state-text">
                <span className={`size-2 shrink-0 rounded-full ${statusDot}`} aria-hidden />{botStatusText(bot)}
              </span>
              <span className="flex flex-wrap items-center gap-1.5">
                {isArchived ? (
                  <>
                    <button type="button" className={PRIMARY_BUTTON} data-testid="bot-restore" disabled={!!busy} onClick={() => void run("bot_unarchive", { botId: bot.id })}><Icon name="ArchiveRestore" />Restore</button>
                    {bot.primary === false ? <button type="button" className={DANGER_BUTTON} data-testid="bot-delete" disabled={!!busy} onClick={() => setSheet("delete")}><Icon name="Trash2" />Delete Bot</button> : null}
                  </>
                ) : (
                  <>
                    {bot.state === "active"
                      ? <button type="button" className={OUTLINE_BUTTON} data-testid="bot-state-pause" disabled={!!busy} onClick={() => void run("bot_pause")}><Icon name="Pause" />Pause</button>
                      : <button type="button" className={PRIMARY_BUTTON} data-testid="bot-state-resume" disabled={!!busy} onClick={() => void run("bot_resume")}><Icon name="Play" />{resumeWord(bot)}</button>}
                    {bot.state !== "stopped" ? <button type="button" className={GHOST_BUTTON} data-testid="bot-state-stop" disabled={!!busy} onClick={() => setSheet("stop")}><Icon name="Square" />Stop…</button> : null}
                    {bot.primary === false ? <button type="button" className={OUTLINE_BUTTON} data-testid="bot-archive" disabled={!!busy} onClick={() => setSheet("archive")}><Icon name="Archive" />Archive…</button> : null}
                    {bot.primary === false ? <button type="button" className={DANGER_BUTTON} data-testid="bot-delete" disabled={!!busy} onClick={() => setSheet("delete")}><Icon name="Trash2" />Delete Bot</button> : null}
                  </>
                )}
              </span>
            </div>
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
          </Part>
        </div>
      </div>
      {switching && bot.threadId && bot.providerId && bot.model
        ? <SwitchModelDialog threadId={bot.threadId} providerId={bot.providerId} model={bot.model} modelName={bot.modelName} onClose={() => setSwitching(false)} onSwitched={() => refresh()} />
        : null}
      {pickingDefault ? <DefaultModelDialog botId={bot.id} onClose={() => { setPickingDefault(false); refresh(); }} /> : null}
      {sheets}
    </div>
  );
}

function Part({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={`controls-${id}`} aria-label={title} data-controls={id} className="flex scroll-mt-4 flex-col gap-3 py-6 first:pt-0">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, value, action }: { label: string; value?: string; action: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center gap-4 text-sm">
      <span className="w-36 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{value}</span>
      {action}
    </div>
  );
}
