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
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { StudioBar } from "../../kit/app/index";
import { PageBar } from "../page-bar";
import { errorMessage } from "../../kit/format";
import { toReasoningLevel } from "../../kit/reasoning";
import { useNow } from "../../kit/app/visible-poll";
import { useGlass } from "../../theme/glass";
import { BACKING_SELECTORS } from "../../theme/tokens";
import { useCall, useLive } from "../live";
import { isSingleThreadBot } from "../../bot/single-thread";
import { shortAge } from "./model";
import { isReadOnly, parseAutoModel, profileById, type Profile } from "../../ask/profiles";
import { cycleNewPageProfile, setNewPageBotPicker, setNewPagePicker, useNewPageDraft, useNewRequest } from "../../ask/ui/new-page";
import { useAskList } from "../../ask/ui/use-ask";
import { useProfiles } from "../../ask/ui/use-profiles";
import type { AskView } from "../../ask/contract";

export const START_PAGE_ATTRIBUTE = "data-studio-start-page";
export const START_PAGE_CSS = `${BACKING_SELECTORS.pages}:has([${START_PAGE_ATTRIBUTE}]) { background: none; -webkit-backdrop-filter: none; backdrop-filter: none; box-shadow: none; }`;
/** A read-only profile's chat has no project, workspace or permission to pick: BB's composer footer (both pickers) hides. */
export const READ_ONLY_CSS = `[${START_PAGE_ATTRIBUTE}][data-read-only] [data-new-thread-footer] { display: none; }`;

/** The question in a composer request: its text parts. */
export function requestText(request: Pick<NewThreadRequest, "input">): string {
  return (request.input as readonly { type?: string; text?: string }[]).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text!.trim()).filter(Boolean).join("\n\n");
}

/** The Bot a profile's chats belong to on this page: the page's Bot for "primary", null for none. */
export function profileBot(profile: Profile | null, pageBotId: string): string | null {
  if (!profile || profile.bot === "primary") return pageBotId;
  return profile.bot === "none" ? null : profile.bot;
}

/** What the composer starts on for a profile: Instant's routed model (shown; the question's tier picks), a fixed model, else the Bot's. */
export function profilePreset(profile: Profile | null, botDefault: { providerId: string; model: string; reasoningLevel?: string | null } | null): { providerId: string; model: string; reasoningLevel?: string | null } | null {
  if (profile?.model.kind === "fixed") return { providerId: profile.model.providerId, model: profile.model.model, reasoningLevel: profile.model.reasoningLevel };
  if (profile?.model.kind === "auto") return parseAutoModel(profile.model.fast) ?? { providerId: "codex", model: "gpt-6-luna", reasoningLevel: "low" };
  return botDefault;
}

/** The composer's text field under `root`. */
const EDITABLE = '[contenteditable="true"], textarea';
export const composerField = (root: HTMLElement | null): HTMLElement | null => root?.querySelector<HTMLElement>(EDITABLE) ?? null;
/** When the page asks again for focus after landing: once painted, and once whatever landed it is done. */
export const REFOCUS_AFTER_MS = 150;

/** Shift+Tab in the composer's field, which no menu of the composer took: Next profile. */
export function isNextProfileKey(event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "defaultPrevented" | "target"> & { nativeEvent?: { isComposing?: boolean } }): boolean {
  if (event.defaultPrevented || event.key !== "Tab" || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent?.isComposing) return false;
  return event.target instanceof Element && !!event.target.closest(EDITABLE);
}

/** A row of the Instant chats under the composer: handed off, it opens as its thread. */
function ChatRow({ ask, now, onOpen }: { ask: AskView; now: number; onOpen(threadId: string): void }) {
  return (
    <li>
      <button type="button" data-testid="new-recent-row" onClick={() => onOpen(ask.kept ? ask.keptThreadId ?? ask.id : ask.id)}
        className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-1.5 text-left hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        <span className="min-w-0 flex-1">
          <b className="block truncate text-[13px] font-medium text-foreground">{ask.origin === "btw" ? `btw: ${ask.title}` : ask.title}</b>
          <span className="block truncate text-xs text-muted-foreground">{ask.kept ? "Handed off →" : ask.waiting ? ask.waiting === "approval" ? "Waiting for approval" : "Waiting for your answer" : ask.summary}</span>
        </span>
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">{shortAge(ask.updatedAt, now)}</span>
      </button>
    </li>
  );
}

function RecentChats({ onOpen }: { onOpen(threadId: string): void }) {
  const query = useNewPageDraft();
  const asks = useAskList(query, true);
  const now = useNow(60_000);
  const searching = !!query.trim();
  if (asks && !asks.length && !searching) return null;
  return (
    <section aria-label="Recent Instant chats" data-testid="new-recent" className="mt-4">
      <div className="flex items-center justify-between px-2.5 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
        <span>{searching ? "INSTANT CHATS" : "RECENT"}</span>
        <span className="font-normal">{searching ? asks ? `${asks.length} found` : "" : "type to search"}</span>
      </div>
      <ul className="flex flex-col">
        {(asks ?? []).map((ask) => <ChatRow key={ask.id} ask={ask} now={now} onOpen={onOpen} />)}
        {asks && !asks.length ? <li className="px-2.5 py-2 text-xs text-muted-foreground">No chat matches. ↵ asks it.</li> : null}
      </ul>
    </section>
  );
}

export function NewConversationPage({ botId, projectId }: { botId: string; projectId: string | null }) {
  const call = useCall();
  const navigate = useBbNavigate();
  const profilesState = useProfiles();
  const settings = profilesState.value;
  const asked = useNewRequest();
  const [picked, setPicked] = useState<string | null>(asked.profileId);
  const [selectedBot, setSelectedBot] = useState<string | null | undefined>(asked.botId ?? undefined);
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
  // Mod+N, the New row, or a bot's + button: back to the profile/bot they ask for (or the default), the composer focused.
  // A per-bot + button switches out of a read-only default (Instant) to the first writable profile; if only read-only
  // profiles exist, stay strictly read-only and bot-neutral (never display Instant while submitting a writable thread).
  useEffect(() => {
    if (asked.profileId) {
      setPicked(asked.profileId);
      const chosen = settings ? profileById(settings, asked.profileId) : null;
      setSelectedBot(chosen && isReadOnly(chosen) ? undefined : (asked.botId ?? undefined));
    } else if (asked.botId && settings) {
      const fallback = profileById(settings, settings.newDefault) ?? settings.profiles[0] ?? null;
      if (fallback && isReadOnly(fallback)) {
        const writable = settings.profiles.find((each) => !isReadOnly(each));
        if (writable) {
          setPicked(writable.id);
          setSelectedBot(asked.botId);
        } else {
          setPicked(null);
          setSelectedBot(undefined);
        }
      } else {
        setPicked(null);
        setSelectedBot(asked.botId);
      }
    } else {
      setPicked(null);
      setSelectedBot(asked.botId ?? undefined);
    }
  }, [asked.n, asked.profileId, asked.botId, settings]);
  useEffect(() => { setSelectedBot(asked.botId ?? undefined); }, [botId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => settleFocus(), [asked.n, settleFocus]);
  const profile = settings ? profileById(settings, picked) ?? profileById(settings, settings.newDefault) ?? settings.profiles[0] ?? null : null;
  // Another profile remounts the composer (and the picker's menu, closing, hands focus back to its button): focus stays in the composer.
  const profileId = profile?.id ?? null;
  const landed = useRef(false);
  useEffect(() => {
    if (!landed.current) { landed.current = true; return; }
    return settleFocus();
  }, [profileId, settleFocus]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isNextProfileKey(event) && cycleNewPageProfile()) event.preventDefault();
  };
  useEffect(() => {
    if (!settings || !profile) return;
    setNewPagePicker({
      profiles: settings.profiles,
      current: profile,
      pick: (nextProfileId) => {
        setPicked(nextProfileId);
        const nextProfile = profileById(settings, nextProfileId);
        if (nextProfile && isReadOnly(nextProfile)) setSelectedBot(undefined);
      },
    });
    return () => setNewPagePicker(null);
  }, [settings, profile]);
  const singleThreadIds = useMemo(() => new Set(bots.filter((each) => isSingleThreadBot(each)).map((each) => each.id)), [bots]);
  const multiThreadBots = useMemo(() => bots.filter((each) => !singleThreadIds.has(each.id)), [bots, singleThreadIds]);
  const readOnly = !!profile && isReadOnly(profile);
  const defaultBot = profileBot(profile, botId);
  const rawBot = readOnly ? null : (selectedBot !== undefined ? selectedBot : defaultBot);
  const resolvedBot = rawBot && singleThreadIds.has(rawBot) ? (multiThreadBots[0]?.id ?? null) : rawBot;
  const view = useLive("bot_get", { botId: resolvedBot ?? botId }, { pollMs: 0 });
  const botView = view.data?.bot ?? null;
  const bot = resolvedBot && botView?.id === resolvedBot && isSingleThreadBot(botView) ? (multiThreadBots[0]?.id ?? null) : resolvedBot;
  const pickerBotId = readOnly ? null : (selectedBot !== undefined && !(selectedBot && singleThreadIds.has(selectedBot)) ? selectedBot : (profile?.bot === "none" ? null : bot));
  useEffect(() => {
    if (!multiThreadBots.length) { setNewPageBotPicker(null); return; }
    setNewPageBotPicker({
      bots: multiThreadBots,
      botId: pickerBotId,
      readOnly,
      pick: (nextBotId) => {
        if (nextBotId !== null && readOnly) {
          const writable = settings?.profiles.find((each) => !isReadOnly(each)) ?? null;
          if (!writable) { setSelectedBot(undefined); return; }
          setPicked(writable.id);
        }
        setSelectedBot(nextBotId);
      },
    });
    return () => setNewPageBotPicker(null);
  }, [multiThreadBots, pickerBotId, readOnly, settings]);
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
  const preset = profilePreset(profile, bot && botView?.id === bot ? botView.defaultModel ?? null : null);
  const permission = profile && profile.changes !== "off" && profile.changes !== "default" ? profile.changes : null;
  const glass = useGlass();

  const submit = async (request: NewThreadRequest) => {
    setError(null);
    try {
      if (!profile) {
        const message = profilesState.error || "Profiles are still loading.";
        throw new Error(message);
      }
      if (readOnly) {
        const text = requestText(request);
        const started = await call("ask.start", { text, profileId: profile.id, origin: "new" });
        navigate.toThread(started.threadId);
        return;
      }
      let finalRequest = { ...request, reasoningLevel: toReasoningLevel(request.reasoningLevel) };
      if (bot !== null && !targetThreadsReady) {
        const loaded = await call("bot_threads_view", { botId: bot });
        const mainProject = loaded?.conversations.find((row) => row.isMain)?.projectId ?? null;
        if (mainProject) finalRequest = { ...finalRequest, projectId: mainProject };
      }
      const { threadId } = await call("bot_conversation_start", { botId: bot, request: finalRequest });
      navigate.toThread(threadId);
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  };

  return (
    <div ref={pageRef} onKeyDown={onKeyDown} data-testid="new-conversation-page" data-profile={profile?.id ?? ""} data-bot={bot ?? ""} {...{ [START_PAGE_ATTRIBUTE]: "" }} {...(readOnly ? { "data-read-only": "" } : {})} className="flex h-full min-h-0 flex-col text-foreground">
      <style>{`${START_PAGE_CSS}\n${READ_ONLY_CSS}`}</style>
      {glass ? <StudioBar slotOnly><span hidden /></StudioBar> : <PageBar title="New" detail={profile ? profile.name : botView?.name} />}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col justify-center gap-2 px-4 pt-12 pb-[16vh]">
          {view.error && !view.data ? <p role="alert" className="text-sm text-destructive">{view.error}</p> : null}
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
          {missing ? <p className="text-sm text-muted-foreground">No Bot</p> : (
            <NewThreadComposer
              key={`${bot ?? "none"}:${selectedProjectId ?? ""}:${profile?.id ?? ""}`}
              className="studio-conversation-composer"
              layout="document"
              draftKey={`studio-bot-new:${bot ?? "none"}`}
              focusRequest={focus}
              placeholder={readOnly ? "Ask anything…" : undefined}
              {...(selectedProjectId && !readOnly ? { defaultProjectId: selectedProjectId } : {})}
              {...(preset ? { defaultProviderId: preset.providerId, defaultModel: preset.model, ...(preset.reasoningLevel ? { defaultReasoningLevel: preset.reasoningLevel } : {}) } : {})}
              {...(permission ? { defaultPermissionMode: permission } : {})}
              onSubmit={submit}
            />
          )}
          {profile ? (
            <p data-testid="new-profile-line" className="px-1 text-xs text-muted-foreground">
              <span aria-hidden className={readOnly ? "text-warning" : undefined}>{profile.icon}</span> <b className="font-medium text-foreground">{profile.name}</b>{profile.description ? `: ${profile.description}` : ""}
            </p>
          ) : null}
          {readOnly ? <RecentChats onOpen={(threadId) => navigate.toThread(threadId)} /> : null}
        </div>
      </div>
    </div>
  );
}
