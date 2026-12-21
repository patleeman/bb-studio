// A Bot's settings page (/plugins/studio/studio/bot[/<botId>][/controls|/edit])
// and the Bot info block at the top of BB's thread Info tab (BotInfoSection).
// Both /bot/<id> and /bot/<id>/controls route to BotControls so no old link ever 404s.
import { useEffect, useState } from "react";
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { PageColumn, usePathname, openAppPath } from "../../kit/app/index";
import type { BotView } from "../../contract";
import { STARTER_BOT } from "../../starter-bot";
import { useLive } from "../live";
import { BOT_COLORS, BOT_SHAPES, BOT_STYLES, DEFAULT_SHAPE } from "./BotAvatar";
import { BotInfoRows } from "./BotInfoRows";
import { BotControls } from "./BotControls";
import { useAction } from "./bot-controls-shared";
import { EditSpace } from "../conversations/EditSpace";
import { Welcome } from "./Onboarding";
import { startingDefault, type DefaultModelChoice } from "./DefaultModel";
import { useOpenThread } from "./workspace";
import { botLanding, readLastBotThread, threadLocator } from "./threadListSwitch";
import { botPath, forBot, rememberBot, useBotSelection } from "./selection";
import { isBareBotPath, isEditBotPath } from "./paths";

/** The first Bot's name until it picks its own; a further Bot's. */
export const FIRST_BOT_NAME = STARTER_BOT.name;
export const NEXT_BOT_NAME = "New Bot";

/**
 * The bare Bot page (/plugins/studio/studio/bot) opens the window's last Bot thread
 * while it exists, else the Bot's chat. True while it decides; false once the page
 * itself should show (no Bot, or no thread).
 */
function useBotLanding(bare: boolean, view: BotView | undefined): boolean {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [settled, setSettled] = useState(false);
  const chatId = view?.bot?.threadId ?? null;
  const ready = bare && !!view;
  useEffect(() => { if (!bare) setSettled(false); }, [bare]);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void botLanding(readLastBotThread(), chatId, threadLocator(sdk)).then((target) => {
      if (cancelled) return;
      if (!target) { setSettled(true); return; }
      window.history.replaceState(window.history.state, "", target.path);
      navigate.toThread(target.threadId);
    });
    return () => { cancelled = true; };
  }, [ready, chatId, sdk, navigate]);
  return bare && !settled;
}

function CreateBot({ first, defaultModel, onCreated }: { first: boolean; defaultModel?: DefaultModelChoice | null; onCreated(): void }) {
  const look = first
    ? { shape: DEFAULT_SHAPE, color: BOT_COLORS[0] as string, emoji: "🤖" }
    : { shape: (BOT_SHAPES[3] ?? DEFAULT_SHAPE), color: (BOT_COLORS[2] ?? BOT_COLORS[0]) as string, emoji: "🤖" };
  const { run, busy, error } = useAction(onCreated);
  const openThread = useOpenThread();
  const make = async (goal: string, model?: DefaultModelChoice) => {
    if (busy) return false;
    const made = await run("bot_create", {
      name: first ? FIRST_BOT_NAME : NEXT_BOT_NAME,
      avatar: look.emoji,
      shape: look.shape,
      color: look.color,
      setup: goal,
      ...(model?.providerId ? { providerId: model.providerId, ...(model.model ? { model: model.model } : {}), reasoning: model.reasoningLevel } : {}),
    }) as BotView | null;
    if (made?.bot) {
      rememberBot(made.bot.id);
      if (made.bot.threadId) openThread(made.bot.threadId);
      else openAppPath(botPath(made.bot.id), { replace: true });
    }
    return !!made;
  };
  return <Welcome first={first} look={look} defaultModel={defaultModel} busy={!!busy} error={error} onCreate={make} />;
}

/** The Bot page (nav panel `bot`): the selected Bot's Settings / Controls, Edit space, or the create flow. */
export function BotPanel() {
  const { botId, creating } = useBotSelection();
  const pathname = usePathname();
  const view = useLive("bot_get", forBot(creating ? undefined : botId), { pollMs: 30_000 });
  const landing = useBotLanding(isBareBotPath(pathname), view.data ?? undefined);
  if (view.loading && !view.data) return <PageColumn><p className="text-sm text-muted-foreground">Loading…</p></PageColumn>;
  if (view.error && !view.data) return <PageColumn><p role="alert" className="text-sm text-destructive">{view.error}</p></PageColumn>;
  if (landing) return <PageColumn><p className="text-sm text-muted-foreground">Loading…</p></PageColumn>;
  const bot = view.data?.bot;
  if (!bot || creating) return <CreateBot key={creating ? "new" : "first"} first={!bot} defaultModel={startingDefault(bot)} onCreated={view.refresh} />;
  return <InfoPage key={bot.id} view={view.data!} refresh={view.refresh} />;
}

function EditBotView({ view, refresh }: { view: BotView; refresh(): void }) {
  const spaces = useLive("bot_spaces", {}, { pollMs: 0 });
  const bot = view.bot!;
  const space = spaces.data?.bots.find((each) => each.id === bot.id) ?? {
    id: bot.id,
    name: bot.name,
    avatar: bot.avatar,
    shape: bot.shape ?? null,
    color: bot.color ?? null,
    primary: bot.primary !== false,
    mainThreadId: bot.threadId ?? null,
    needsYou: false,
    appearance: bot.appearance ?? null,
  };
  return (
    <EditSpace
      key={bot.id}
      bot={space}
      bots={spaces.data?.bots}
      page
      onClose={() => { refresh(); openAppPath(botPath(bot.id)); }}
      onRemoved={() => { refresh(); openAppPath("/plugins/studio/studio"); }}
    />
  );
}

// The page scrolls as a whole, at the page's width, like every Studio page.
function InfoPage({ view, refresh }: { view: BotView; refresh(): void }) {
  const pathname = usePathname();
  const body = isEditBotPath(pathname)
    ? <EditBotView view={view} refresh={refresh} />
    : <BotControls view={view} refresh={refresh} />;
  return (
    <PageColumn className="max-w-6xl pt-0 pb-0 @max-3xl/page:pt-0">
      <style>{BOT_STYLES}</style>
      {body}
    </PageColumn>
  );
}

/**
 * The Bot's block at the top of BB's thread Info tab, on a thread a Bot owns
 * (its conversations and workers): BB's own Info rows. Nothing on any other
 * thread, whose Info tab stays BB's.
 */
export function BotInfoSection({ threadId }: { threadId: string }) {
  const owner = useLive("bot_thread_owner", { threadId }, { pollMs: 120_000 });
  const botId = owner.data?.botId ?? null;
  const view = useLive("bot_get", botId ? { botId } : {}, { enabled: !!botId, pollMs: 30_000 });
  if (!botId || !view.data?.bot) return null;
  return <BotInfoRows key={view.data.bot.id} threadId={threadId} view={view.data} refresh={view.refresh} openPath={openAppPath} />;
}
