import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import type { BotThreadInfo } from "../../bot/threads-contract";
import type { rpcContract } from "../../contract";
import { routeContainer } from "../../kit/app/container";
import type { CommandPaletteProps } from "../../kit/app/host-sdk";
import { openAppPath } from "../../kit/app/nav";
import type { UntypedRpc as Rpc } from "../../kit/app/provider-call";
import { hasHostWindows, useHostWindows } from "../../kit/app/windows";
import { STUDIO_PLUGIN_ID } from "../../kit/contract";
import { errorMessage } from "../../kit/format";
import { useStudioSettings } from "../../settings/ui/use-settings";
import { requestVoiceSection, STUDIO_SETTINGS_PATH } from "../../settings/ui/voice-anchor";
import { currentBot, landingFor, setCurrentBot, showBotNumber } from "../../ui/conversations/state";
import { peekLive } from "../../ui/live";
import { useOpenLink } from "../../links/open";
import { linkFor } from "../../links/router";
import { focusWorkbenchElement, getSidebarShortcutActions, openShortcutsModal, openThreadPicker } from "../../shortcuts/state";
import { appCommandEntries, studioCommandEntries } from "../commands";
import { applyThemeToShownBot, cycleTheme, shownBotThemeChoices, THEME_NEXT_COMMAND, THEME_PREVIOUS_COMMAND } from "../../theme/ui/quick";
import { setLauncherRuntime } from "../items";
import type { LauncherRow } from "../rank";
import { Omnibar, type OmnibarRun } from "./Omnibar";
import { launcherEntry, useAppCommandList, useLauncherItems, useSpaces } from "./omnibar-data";

const MAIN_WINDOW_APP = "studio";

const THEME_NEXT_ID = `plugin:${STUDIO_PLUGIN_ID}/${THEME_NEXT_COMMAND}`;
const THEME_PREVIOUS_ID = `plugin:${STUDIO_PLUGIN_ID}/${THEME_PREVIOUS_COMMAND}`;

const later = (run: () => void | Promise<void>) => () => { void Promise.resolve().then(run).catch((cause: unknown) => { toast.error(errorMessage(cause)); }); };

export function StudioCommandPalette({ initialMode, close, experimental_onEscape }: CommandPaletteProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const openLink = useOpenLink();
  const windows = useHostWindows();
  const { values, set } = useStudioSettings();
  const items = useLauncherItems();
  const commands = useAppCommandList();
  const spaces = useSpaces();
  const [threadId] = useState(() => { const container = routeContainer(); return container?.kind === "thread" ? container.threadId : null; });
  const [info, setInfo] = useState<BotThreadInfo | null | undefined>(undefined);
  const [archivedBots, setArchivedBots] = useState<{ id: string; name: string }[]>(() => {
    const cached = typeof peekLive === "function" ? peekLive("bot_list", { includeArchived: true }) : null;
    return (cached?.bots ?? []).filter((each) => each.archivedAt != null).map((each) => ({ id: each.id, name: each.name }));
  });
  const [themes] = useState(shownBotThemeChoices);

  useEffect(() => { setLauncherRuntime({ rpc: rpc as unknown as Rpc, windows }); }, [rpc, windows]);

  useEffect(() => {
    if (typeof peekLive === "function" && peekLive("bot_list", { includeArchived: true })) return;
    let live = true;
    void rpc.call("bot_list", { includeArchived: true }).then((answer) => {
      if (!live) return;
      const archived = (answer?.bots ?? []).filter((each) => each.archivedAt != null).map((each) => ({ id: each.id, name: each.name }));
      setArchivedBots(archived);
    }, () => {});
    return () => { live = false; };
  }, [rpc]);

  useEffect(() => {
    if (!threadId) return;
    let live = true;
    void rpc.call("bot_thread_info", { threadId }).then((answer) => { if (live) setInfo(answer?.info ?? null); }, () => { if (live) setInfo(null); });
    return () => { live = false; };
  }, [rpc, threadId]);

  const shownBotId = currentBot() ?? spaces.currentBotId ?? spaces.bots[0]?.id ?? null;
  const askBot = info ? { id: info.botId, name: info.botName } : spaces.bots.find((bot) => bot.id === shownBotId) ?? null;

  const entries = useMemo(() => {
    const own = [
      ...items.filter((item) => !(item.pluginId === STUDIO_PLUGIN_ID && item.id === MAIN_WINDOW_APP)).map((item) => ({ ...launcherEntry(item), run: later(item.run) })),
      ...studioCommandEntries({
        themes, themeShortcuts: { next: commands.find((command) => command.id === THEME_NEXT_ID)?.shortcut, previous: commands.find((command) => command.id === THEME_PREVIOUS_ID)?.shortcut },
        bots: spaces.bots, archivedBots, currentBotId: shownBotId, activeThreadId: threadId, settings: values, windows: hasHostWindows,
      }, {
        switchBot: (botId) => {
          const index = spaces.bots.findIndex((bot) => bot.id === botId) + 1;
          if (showBotNumber(index)) return;
          setCurrentBot(botId);
          void landingFor(botId, (input) => rpc.call("bot_landing", input)).then((target) => {
            if (target) navigate.toThread(target);
            else navigate.toPluginPanel("studio", { subPath: `bot/${encodeURIComponent(botId)}` });
          });
        },
        restoreBot: async (botId, name) => {
          await rpc.call("bot_unarchive", { botId });
          toast.success(`Restored ${name}`);
        },
        openPage: (page) => {
          if (page === "new-bot") { navigate.toPluginPanel("studio", { subPath: "bot/new" }); return; }
          const actions = getSidebarShortcutActions();
          if (actions) { actions.openPage(page); return; }
          if (page === "library") navigate.toPluginPanel("studio", {});
          else if (page === "memory") navigate.toPluginPanel("studio", { subPath: shownBotId ? `memory/${encodeURIComponent(shownBotId)}` : "memory" });
          else if (page === "new") navigate.toPluginPanel("studio", { subPath: "new" });
          else if (page === "conversations") navigate.toPluginPanel("studio", { subPath: shownBotId ? `bot/${encodeURIComponent(shownBotId)}/archive` : "archive" });
        },
        threadAction: (action) => {
          if (!threadId) return;
          if (action === "archive") getSidebarShortcutActions()?.archiveThread(threadId);
          else openThreadPicker({ mode: action, threadId });
        },
        openShortcuts: () => openShortcutsModal(),
        focusZone: (zone) => {
          if (zone === "sidebar") getSidebarShortcutActions()?.focusSidebar();
          else focusWorkbenchElement();
        },
        openSettings: (group) => { if (group === "voice") requestVoiceSection(); openAppPath(STUDIO_SETTINGS_PATH); },
        setSetting: (key, value) => set({ [key]: value }),
        applyTheme: async (themeId) => { await applyThemeToShownBot(themeId); },
        cycleTheme: async (step) => { await cycleTheme(step); },
      }).map((entry) => ({ ...entry, run: later(entry.run) })),
    ];
    return [...own, ...appCommandEntries(themes.length ? commands.filter((command) => command.id !== THEME_NEXT_ID && command.id !== THEME_PREVIOUS_ID) : commands, own)];
  }, [items, spaces, archivedBots, shownBotId, values, set, navigate, commands, themes, rpc, threadId]);
  const runs = useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries]);

  const ask = async (text: string, fresh: boolean): Promise<string> => {
    if (fresh) return (await rpc.call("bot_ask", { text, to: { kind: "new", botId: askBot?.id ?? null } })).threadId;
    const target = threadId ?? (askBot ? await landingFor(askBot.id, (input) => rpc.call("bot_landing", input)) : null);
    if (!target) throw new Error("Make your Bot first.");
    return (await rpc.call("bot_ask", { text, to: { kind: "thread", threadId: target } })).threadId;
  };

  const run = async (row: LauncherRow, how: OmnibarRun) => {
    if (row.type === "ask") {
      const target = await ask(row.text, how.shift);
      close(target === threadId ? undefined : () => navigate.toThread(target));
    } else if (row.type === "url") {
      close(() => { void openLink(row.url, { source: "palette", modifiers: { meta: how.alternate, shift: how.shift } }); });
    } else if (row.type === "document") {
      const { document } = row;
      close(() => { void openLink(document.ref ? linkFor(document.ref) : document.path, { source: "palette", title: document.title, modifiers: { meta: how.alternate, shift: how.shift } }); });
    } else {
      const entry = runs.get(row.key);
      if (!entry) return;
      if (entry.key.startsWith("bb:")) void entry.run();
      else close(() => { void entry.run(); });
    }
  };

  return <Omnibar host="palette" mode={initialMode} entries={entries} botName={askBot?.name ?? null} botId={askBot?.id ?? null} threadId={threadId} onRun={run} onClose={() => close()} onEscape={experimental_onEscape} />;
}
