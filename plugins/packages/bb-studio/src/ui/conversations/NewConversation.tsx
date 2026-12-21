// New (design 7a): every chat starts here, from the sidebar's New row or BB's
// Mod+N (New conversation), on the default profile (Settings › Profiles).
// BB's own new-thread composer (experimental_NewThreadComposer) on a Studio
// page, with Studio's profile picker in its action row (src/ask/ui/
// ProfilePicker.tsx): Instant, Work and the user's own profiles
// (Settings › Profiles). Under the composer, the profile's line, and for a
// read-only profile its recent chats, searched by what's typed.
//
// - A read-only profile (Instant) starts a chat in the ask lockdown
//   (ask.start); it opens in the main area like any thread.
// - A profile with a Bot starts that Bot's conversation (bot_conversation_start)
//   with the composer's request, seeded with the profile's model and permission
//   (the Bot's default model for Work); the user's picks in the composer win.
// - A profile without a Bot starts a plain thread as the profile says.
//
// Landing here focuses the composer, so typing starts at once; the page asks
// again once things settle, since the sidebar, BB's navigation or the picker's
// menu closing can take focus back. Shift+Tab in the composer switches to the
// next profile (as does Studio: Next profile, Mod+Shift+. by default).
//
// The composer mounts at once, from the Bot id in the address. The page is a
// start page: the composer sits in the middle, and under a scene theme the
// main view draws no page card (START_PAGE_CSS), so the composer's own glass
// card is alone on the scene.
import { experimental_NewThreadComposer as NewThreadComposer, useBbNavigate, type NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { getPendingStudioProject, setPendingStudioProject } from "./new-conversation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openAppPath, StudioBar } from "../../kit/app/index";
import { PageBar } from "../page-bar";
import { errorMessage } from "../../kit/format";
import { toReasoningLevel } from "../../kit/reasoning";
import { useGlass } from "../../theme/glass";
import { BACKING_SELECTORS } from "../../theme/tokens";
import { useCall, useLive } from "../live";
import { isSingleThreadBot } from "../../bot/single-thread";
import { setNewPageBotPicker, useNewRequest } from "./new-page";
import { NewCouncilMembersBar } from "../../councils/ui/CouncilMembersBar";
import type { CouncilMemberSpec, CouncilPreset } from "../../councils/contract";

export const START_PAGE_ATTRIBUTE = "data-studio-start-page";
export const START_PAGE_CSS = `${BACKING_SELECTORS.pages}:has([${START_PAGE_ATTRIBUTE}]) { background: none; -webkit-backdrop-filter: none; backdrop-filter: none; box-shadow: none; }`;

/** The question in a composer request: its text parts. */
export function requestText(request: Pick<NewThreadRequest, "input">): string {
  return (request.input as readonly { type?: string; text?: string }[]).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text!.trim()).filter(Boolean).join("\n\n");
}

/** The composer's text field under `root`. */
const EDITABLE = '[contenteditable="true"], textarea';
export const composerField = (root: HTMLElement | null): HTMLElement | null => root?.querySelector<HTMLElement>(EDITABLE) ?? null;
/** When the page asks again for focus after landing: once painted, and once whatever landed it is done. */
export const REFOCUS_AFTER_MS = 150;

export function NewConversationPage({ botId, projectId }: { botId: string; projectId: string | null }) {
  const call = useCall();
  const navigate = useBbNavigate();
  const asked = useNewRequest();
  // Default to an unencumbered thread in Threads (null) unless a Bot's + button explicitly pre-selected one.
  const [selectedBot, setSelectedBot] = useState<string | null>(asked.botId ?? null);
  const [mode, setMode] = useState<"thread" | "council">("thread");
  const [focus, setFocus] = useState(1);
  const pageRef = useRef<HTMLDivElement>(null);
  const spaces = useLive("bot_spaces", {}, { pollMs: 120_000 });
  const bots = useMemo(() => (Array.isArray(spaces.data?.bots) ? spaces.data.bots : []), [spaces.data]);
  // Focus the composer now, and again once painted and once landing is done, unless it has focus by then.
  const settleFocus = useCallback(() => {
    setFocus((n) => n + 1);
    const again = () => {
      const field = composerField(pageRef.current);
      if (!field || !field.contains(document.activeElement)) setFocus((n) => n + 1);
    };
    const frame = requestAnimationFrame(again);
    const timer = setTimeout(again, REFOCUS_AFTER_MS);
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
  }, []);
  useEffect(() => {
    setSelectedBot(asked.botId ?? null);
    if (asked.botId) setMode("thread");
  }, [asked.n, asked.botId]);
  useEffect(() => settleFocus(), [asked.n, settleFocus]);
  const singleThreadIds = useMemo(() => new Set(bots.filter((each) => isSingleThreadBot(each)).map((each) => each.id)), [bots]);
  const multiThreadBots = useMemo(() => bots.filter((each) => !singleThreadIds.has(each.id)), [bots, singleThreadIds]);
  const resolvedBot = selectedBot && singleThreadIds.has(selectedBot) ? null : selectedBot;
  const view = useLive("bot_get", { botId: resolvedBot ?? botId }, { enabled: !!resolvedBot, pollMs: 0 });
  const botView = resolvedBot ? (view.data?.bot ?? null) : null;
  const bot = resolvedBot && botView?.id === resolvedBot && isSingleThreadBot(botView) ? null : resolvedBot;
  useEffect(() => {
    if (!multiThreadBots.length) { setNewPageBotPicker(null); return; }
    setNewPageBotPicker({
      bots: multiThreadBots,
      botId: bot,
      pick: (nextBotId) => setSelectedBot(nextBotId),
    });
    return () => setNewPageBotPicker(null);
  }, [multiThreadBots, bot]);
  const needProjectLookup = !!bot && (bot !== botId || !projectId);
  const targetThreads = useLive("bot_threads_view", bot ? { botId: bot } : {}, { enabled: needProjectLookup, pollMs: 0 });
  const targetThreadsReady = !needProjectLookup || targetThreads.data?.botId === bot;
  const selectedProjectId = bot === null
    ? null
    : bot === botId && projectId
      ? projectId
      : (targetThreads.data && targetThreads.data.botId === bot
          ? targetThreads.data.conversations.find((row) => row.isMain)?.projectId ?? null
          : null);
  const [error, setError] = useState<string | null>(null);
  const missing = !!view.data && !botView && !!bot;
  const preset = bot && botView?.id === bot ? botView.defaultModel ?? null : null;
  const glass = useGlass();

  // Council presets & members (loaded only when Council mode is active).
  const councilPresetsLive = useLive("councils.presets", {}, { enabled: mode === "council", pollMs: 60_000 });
  const councilPresets = useMemo(() => councilPresetsLive.data?.presets ?? [], [councilPresetsLive.data]);
  const councilProviders = useMemo(() => councilPresetsLive.data?.providers ?? [], [councilPresetsLive.data]);
  const defaultCouncilPreset = useMemo(
    () => councilPresets.find((p) => p.isDefault) ?? councilPresets[0] ?? null,
    [councilPresets],
  );
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [councilMembers, setCouncilMembers] = useState<CouncilMemberSpec[]>([]);
  useEffect(() => {
    if (councilMembers.length === 0 && defaultCouncilPreset) {
      setSelectedPresetId(defaultCouncilPreset.id);
      setCouncilMembers(defaultCouncilPreset.members);
    }
  }, [defaultCouncilPreset, councilMembers.length]);

  const selectCouncilPreset = (nextPreset: CouncilPreset) => {
    setSelectedPresetId(nextPreset.id);
    setCouncilMembers(nextPreset.members);
  };

  const [studioProjectId, setStudioProjectId] = useState<string | null>(() => getPendingStudioProject());
  useEffect(() => {
    const next = getPendingStudioProject();
    if (next) {
      setStudioProjectId(next);
      setPendingStudioProject(null);
    }
  }, [botId, projectId]);

  const submit = async (request: NewThreadRequest) => {
    setError(null);
    if (mode === "council") {
      try {
        const prompt = requestText(request) || "See attached.";
        const res = await call("councils.convene", {
          prompt,
          input: request.input as unknown[],
          presetId: selectedPresetId ?? undefined,
          members: councilMembers.length > 0 ? councilMembers : undefined,
          projectId: request.projectId ?? selectedProjectId ?? null,
          botId: bot,
        });
        if (studioProjectId) {
          await call("studio_projects_attach_item", {
            projectId: studioProjectId,
            itemKey: `councils:${res.council.id}`,
          }).catch(() => {});
        }
        openAppPath(`/plugins/studio/studio/councils/${encodeURIComponent(res.council.id)}`);
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      }
      return;
    }
    try {
      let finalRequest = { ...request, reasoningLevel: toReasoningLevel(request.reasoningLevel) };
      if (bot !== null && !targetThreadsReady) {
        const loaded = await call("bot_threads_view", { botId: bot });
        const mainProject = loaded?.conversations.find((row) => row.isMain)?.projectId ?? null;
        if (mainProject) finalRequest = { ...finalRequest, projectId: mainProject };
      }
      const { threadId } = await call("bot_conversation_start", { botId: bot, request: finalRequest });
      if (studioProjectId) {
        await call("studio_projects_attach_thread", { projectId: studioProjectId, threadId }).catch(() => {});
      }
      navigate.toThread(threadId);
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  };

  return (
    <div ref={pageRef} data-testid="new-conversation-page" data-bot={bot ?? ""} {...{ [START_PAGE_ATTRIBUTE]: "" }} className="flex h-full min-h-0 flex-col text-foreground">
      <style>{START_PAGE_CSS}</style>
      {glass ? <StudioBar slotOnly><span hidden /></StudioBar> : <PageBar title="New" detail={botView?.name ?? "Threads"} />}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col justify-center gap-3 px-4 pt-12 pb-[16vh]">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <div role="tablist" aria-label="Conversation mode" className="inline-flex items-center gap-0.5 rounded-full border border-border/70 bg-card/60 p-0.5 text-xs">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "thread"}
                onClick={() => setMode("thread")}
                className={`rounded-full px-3 py-1 font-medium transition-colors ${
                  mode === "thread"
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Thread
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "council"}
                onClick={() => setMode("council")}
                className={`rounded-full px-3 py-1 font-medium transition-colors ${
                  mode === "council"
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Group
              </button>
            </div>
            {mode === "council" ? (
              <NewCouncilMembersBar
                presets={councilPresets}
                providers={councilProviders}
                selectedPresetId={selectedPresetId}
                members={councilMembers}
                onSelectPreset={selectCouncilPreset}
                onChangeMembers={setCouncilMembers}
                onRefreshPresets={() => councilPresetsLive.refresh()}
              />
            ) : null}
          </div>
          {view.error && !view.data && !!bot ? <p role="alert" className="text-sm text-destructive">{view.error}</p> : null}
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
          {missing ? <p className="text-sm text-muted-foreground">No Bot</p> : (
            <NewThreadComposer
              key={`${bot ?? "none"}:${selectedProjectId ?? ""}`}
              className="studio-conversation-composer"
              layout="document"
              draftKey={`studio-bot-new:${bot ?? "none"}`}
              focusRequest={focus}
              placeholder={mode === "council" ? "Message the group…" : "Ask anything…"}
              {...(selectedProjectId ? { defaultProjectId: selectedProjectId } : {})}
              {...(preset ? { defaultProviderId: preset.providerId, defaultModel: preset.model, ...(preset.reasoningLevel ? { defaultReasoningLevel: preset.reasoningLevel } : {}) } : {})}
              onSubmit={submit}
            />
          )}
        </div>
      </div>
    </div>
  );
}
