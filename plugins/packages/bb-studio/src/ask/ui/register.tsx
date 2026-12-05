// Ask in the app: the New page's profile picker and Next profile (the page
// itself is src/ui/conversations/NewConversation.tsx; BB's Mod+N opens it),
// an Instant chat's header button and ⌥⌘↵ (Hand off to thread), the
// "Handed off to" divider, ```ask blocks drawn as cards and offers, and /btw in thread composers with its tab beside the thread.
// Home's Instant option is in src/feed/ui/AskChat.tsx.
import type { ExperimentalCodeFenceRendererProps, ExperimentalMessageMetadataRegistration, ExperimentalTabRegistration, PluginCommandRegistration, PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";
import { OFF_NEW_TAB, registerThreadTab } from "../../kit/app/thread-panel";
import { pageTab } from "../../kit/app/workbench";
import { ASK_FENCE, isBtwDraft, parseBtw } from "../answer";
import { AskFence } from "./AskAnswer";
import { AskTab } from "./AskTab";
import { askOnTheSide, btwMatch, BtwBanner } from "./Btw";
import { handOffAction, handOffCommand, HandoffDivider } from "./Handoff";
import { ASK_TAB } from "./open";
import { cycleNewPageProfile, newPageOpen, NEXT_PROFILE_COMMAND, NEXT_PROFILE_SHORTCUT } from "./new-page";
import { ProfilePicker } from "./ProfilePicker";

interface AskApp {
  slots: {
    experimental_tab(registration: ExperimentalTabRegistration): void;
    experimental_codeFenceRenderer?(registration: { id: string; languages: readonly string[]; component: ComponentType<ExperimentalCodeFenceRendererProps> }): void;
    experimental_threadAction?(registration: PluginThreadActionRegistration<never>): void;
    experimental_messageMetadata?(registration: ExperimentalMessageMetadataRegistration): void;
  };
  commands: { register(registration: PluginCommandRegistration): unknown };
  composer: { customize(registration: object): void };
}

export function registerAsk(app: AskApp, options: { page: boolean; post(method: string, input: unknown): Promise<unknown> }): void {
  // /btw's tab beside a thread (and on the Studio page, where a /btw chat can open too).
  const tab = { title: "Ask", icon: "Search", layout: "flush" as const, ...OFF_NEW_TAB };
  registerThreadTab(app, { id: ASK_TAB, ...tab, component: AskTab });
  if (options.page) app.slots.experimental_tab({ ...pageTab(ASK_TAB), ...tab, component: AskTab } as ExperimentalTabRegistration);

  app.commands.register(handOffCommand(options.post));
  app.slots.experimental_threadAction?.(handOffAction(options.post) as PluginThreadActionRegistration<never>);
  app.slots.experimental_messageMetadata?.({ id: "handoff", placement: "above", component: HandoffDivider });

  app.composer.customize({ id: "new-profile", scopes: ["new-thread"], actions: [{ id: "profile", component: ProfilePicker }] });
  // Next profile on the New page: Shift+Tab in its composer (NewConversation.tsx), and this rebindable command.
  app.commands.register({ id: NEXT_PROFILE_COMMAND, title: "Studio: Next profile", defaultShortcut: { ...NEXT_PROFILE_SHORTCUT }, isAvailable: newPageOpen, run: () => { cycleNewPageProfile(); } });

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
