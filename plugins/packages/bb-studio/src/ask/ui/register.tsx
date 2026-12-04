// Ask v1 in the app: the ask tab beside a thread (and on the Studio page),
// ⌘J to the sidebar field, /btw in thread composers, and ```ask blocks drawn
// as cards in threads. The field itself is in the Bot sidebar's header
// (src/ui/conversations/BotSidebarPanel.tsx); Home's pane in FeedPage.
import type { ExperimentalCodeFenceRendererProps, ExperimentalTabRegistration, PluginCommandRegistration } from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";
import { OFF_NEW_TAB, registerThreadTab } from "../../kit/app/thread-panel";
import { pageTab } from "../../kit/app/workbench";
import { expandHostSidebar } from "../../ui/conversations/state";
import { ASK_FENCE } from "../answer";
import { AskFence } from "./AskAnswer";
import { AskTab } from "./AskTab";
import { askOnTheSide, btwMatch, BtwBanner } from "./Btw";
import { ASK_TAB } from "./open";
import { focusAskField } from "./state";
import { isBtwDraft, parseBtw } from "../answer";

interface AskApp {
  slots: {
    experimental_tab(registration: ExperimentalTabRegistration): void;
    experimental_codeFenceRenderer?(registration: { id: string; languages: readonly string[]; component: ComponentType<ExperimentalCodeFenceRendererProps> }): void;
  };
  commands: { register(registration: PluginCommandRegistration): unknown };
  composer: { customize(registration: object): void };
}

export const ASK_COMMAND = "ask";

export function registerAsk(app: AskApp, options: { page: boolean; post(method: string, input: unknown): Promise<unknown> }): void {
  const tab = { title: "Ask", icon: "Search", layout: "flush" as const, ...OFF_NEW_TAB };
  registerThreadTab(app, { id: ASK_TAB, ...tab, component: AskTab });
  if (options.page) app.slots.experimental_tab({ ...pageTab(ASK_TAB), ...tab, component: AskTab } as ExperimentalTabRegistration);

  // ⌘J: BB's own ⌘J (the side panel) moves to ⌥⌘J in the fork (scripts/fork/core-edits.json); a stock BB drops this default as a conflict.
  app.commands.register({ id: ASK_COMMAND, title: "Ask anything", defaultShortcut: { key: "j", mod: true }, run: () => focusAskField(() => expandHostSidebar()) });

  const start = (input: { text: string; contextThreadId: string; origin: "btw" }) => options.post("ask.start", input) as ReturnType<Parameters<typeof askOnTheSide>[0]>;
  app.composer.customize({
    id: "ask-btw",
    scopes: ["thread"],
    banners: [{ id: "btw", chrome: "bare", component: BtwBanner }],
    richText: { effects: [{ id: "btw", match: btwMatch, className: "text-primary font-medium" }] },
    sendMenu: [{
      id: "ask-on-the-side",
      label: "Ask on the side",
      icon: "Search",
      description: "Answers in a tab beside the thread; the thread doesn't get it.",
      disabled: (composer: { isEmpty: boolean; text: string }) => composer.isEmpty || (isBtwDraft(composer.text) && !parseBtw(composer.text)),
      run: async ({ composer }: { composer: { scope: { kind: string; threadId?: string }; text: string; replace(next: { text: string; mentions: [] }): void } }) => {
        if (composer.scope.kind !== "thread" || !composer.scope.threadId) return;
        const question = parseBtw(composer.text) ?? composer.text.trim();
        if (!question) return;
        await askOnTheSide(start, composer.scope.threadId, question);
        composer.replace({ text: "", mentions: [] });
      },
    }],
  });

  app.slots.experimental_codeFenceRenderer?.({ id: "ask", languages: [ASK_FENCE], component: AskFence });
}
