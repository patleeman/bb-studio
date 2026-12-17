// Studio's settings page: one section per group
// (schema.ts SETTINGS_GROUPS), in order. Fields show only when they apply
// (the home server's URL only for Home server). The Attention settings are
// on the Bot page (BotAttention.tsx). Last, Phone notifications: Studio
// Mobile's push status and test push (PushSection.tsx). BB's Mobile page
// would be the natural home, but stable BB (0.48.1) draws `experimental_page:
// "mobile"` sections only for the machine-access plugin picked under
// "Accessing bb from your phone", so it stays here. API keys come last
// (ApiKeysSection.tsx).
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef } from "react";
import { Button } from "../../kit/ui/index";
import { FallbackModel, JevConnection } from "../../decisions/ui/register";
import { ModelSettings } from "../../talk/ui/model-settings";
import { appliedMenuSettings, menuSettings, needsMenuReload } from "../../reactions/settings";
import { SETTINGS_GROUPS, STUDIO_SETTINGS } from "../schema";
import { Card, Disclosure, Row, SectionState, Segmented, SettingControl, SettingRow, SubHeading } from "./controls";
import { ApiKeysSection } from "./ApiKeysSection";
import { AgentContextSection } from "./AgentContextSection";
import { DeskPresenceOverlay } from "./DeskPresenceOverlay";
import { PushSection } from "./PushSection";
import { SkillsRegistrySection } from "./SkillsRegistrySection";
import { useStudioSettings } from "./use-settings";
import { takeVoiceSectionRequest, VOICE_SECTION_ANCHOR } from "./voice-anchor";
import { hasHostWindows, useHostWindows } from "../../kit/app/windows";
import { toReasoningLevel } from "../../kit/reasoning";
import { DefaultModelPicker } from "../../ui/bot/DefaultModel";
import { HOTKEY_ALTERNATIVES, hotkeyHint, hotkeyWords, sameHotkey, useWindowHotkey } from "../../windows/hotkey";
import { LAUNCHER_WINDOW_ID, launcherWindowOptions } from "../../launcher/shared";

function VoiceSection() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!takeVoiceSectionRequest()) return;
    const timers = [0, 300, 800, 1600].map((ms) => setTimeout(() => ref.current?.scrollIntoView({ block: "start" }), ms));
    return () => timers.forEach(clearTimeout);
  }, []);
  return (
    <div ref={ref} id={VOICE_SECTION_ANCHOR} data-testid="studio-settings-voice" className="scroll-mt-4">
      <SectionState>
        <Card>
          <SettingRow k="holdToTalkKey" />
          <SettingRow k="replaceBuiltInDictation" />
        </Card>
      </SectionState>
    </div>
  );
}

function RecordingsSection() {
  return (
    <SectionState>
      <Card>
        <SettingRow k="autoTitle" />
        <SettingRow k="autoMeetingNotes" />
        <SettingRow k="dictationAudioDays" />
        <Disclosure label="Models for titles, summaries and cleanup" testId="settings-talk-models">
          <div className="px-4 py-3"><ModelSettings /></div>
        </Disclosure>
      </Card>
    </SectionState>
  );
}

function RepliesSection() {
  const { values, set } = useStudioSettings();
  const applied = appliedMenuSettings();
  const reload = !!values && !!applied && needsMenuReload(applied, menuSettings(values));
  const quote = !values?.quoteSelection ? "off" : values.quotePosition === "after" ? "after" : "before";
  return (
    <SectionState>
      <Card>
        <SettingRow k="explore_next" />
        <SettingRow k="explore_explore" indent />
        <SettingRow k="explore_quickReplies" indent />
        <SettingRow k="explore_replyItems" indent />
        <SubHeading>Reactions</SubHeading>
        <SettingRow k="reactionDefaultPack" />
        <SettingRow k="emojiItems" />
        <SettingRow k="showInSelectionMenu" />
        <SettingRow k="showInAssistantBar" />
        <SettingRow k="showInUserBar" />
        <Row label={STUDIO_SETTINGS.quoteSelection.label} testId="setting-quoteSelection">
          <Segmented label="Quote the selected text" value={quote}
            options={[{ value: "before", label: "Before" }, { value: "after", label: "After" }, { value: "off", label: "Off" }]}
            onChange={(next) => void set(next === "off" ? { quoteSelection: false } : { quoteSelection: true, quotePosition: next })} />
        </Row>
        {reload ? (
          <Row label="Reload to apply">
            <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>Reload window</Button>
          </Row>
        ) : null}
      </Card>
    </SectionState>
  );
}

function ThreadsSection() {
  const { values, set } = useStudioSettings();
  const hasWorker = !!(values?.workerProviderId && values?.workerModel);
  const displayedReasoning = toReasoningLevel(values?.workerReasoning || undefined);
  const workerValue = hasWorker
    ? { providerId: values.workerProviderId, model: values.workerModel, reasoningLevel: displayedReasoning }
    : null;
  return (
    <SectionState>
      <Card>
        <SettingRow k="decisions_enabled" />
        <SettingRow k="autoResumeThreads" />
        <SettingRow k="snapshotsPerPage" />
        <SubHeading>Worker model</SubHeading>
        <Row
          label="Worker model"
          description="Default model for bounded subtasks delegated with worker_spawn. Leave unset to use the orchestrator's model."
          testId="setting-workerModel"
        >
          <div className="flex flex-wrap items-center gap-2">
            <DefaultModelPicker
              value={workerValue}
              align="end"
              onChange={(next) => {
                // Preserve empty ("provider default") when the user only changed provider/model.
                const nextReasoning = !values?.workerReasoning && next.reasoningLevel === displayedReasoning
                  ? ""
                  : (next.reasoningLevel ?? "");
                void set({
                  workerProviderId: next.providerId,
                  workerModel: next.model,
                  workerReasoning: nextReasoning,
                }).catch(() => {});
              }}
            />
            {hasWorker ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="setting-workerModel-clear"
                onClick={() => void set({ workerProviderId: "", workerModel: "", workerReasoning: "" }).catch(() => {})}
              >
                None (use orchestrator)
              </Button>
            ) : (
              <span data-testid="setting-workerModel-none" className="text-xs text-muted-foreground">
                None (use orchestrator)
              </span>
            )}
          </div>
        </Row>
        <SettingRow k="workerOfflineFallback" />
      </Card>
    </SectionState>
  );
}

/** What the system made of a window's shortcut, under its field: accepted, the alternate in use, or taken, with other shortcuts to set in one click. */
function HotkeyStatus({ k, held }: { k: "launcherHotkey"; held: ReturnType<typeof useWindowHotkey> }) {
  const { values, set } = useStudioSettings();
  const windows = useHostWindows();
  const wanted = (values?.[k] ?? "").trim();
  if (!windows.native || !wanted || held.status === null) return null;
  const failed = held.status === "alternate" || held.status === "taken";
  const others = HOTKEY_ALTERNATIVES.filter((hotkey) => !sameHotkey(hotkey, wanted));
  return (
    <span data-testid={`setting-${k}-status`} className="mt-0.5 block">
      {failed
        ? <span role="status" data-testid={`setting-${k}-note`} className="block text-warning">{held.note}</span>
        : <span role="status" className="block">The system accepted {hotkeyWords(wanted)}.</span>}
      {failed ? (
        <span className="mt-1 flex flex-wrap items-center gap-1.5">
          <span>Use instead:</span>
          {others.map((hotkey) => <Button key={hotkey} type="button" size="sm" variant="outline" data-testid={`setting-${k}-use-${hotkey}`} aria-label={hotkeyWords(hotkey)} onClick={() => void set({ [k]: hotkey }).catch(() => {})}>{hotkeyHint(hotkey)}</Button>)}
        </span>
      ) : null}
    </span>
  );
}

/** The launcher (src/launcher): its shortcut, what the system made of it, and a button to show it now. */
function WindowsSection() {
  const { values } = useStudioSettings();
  const windows = useHostWindows();
  // The shortcut BB holds, which is not the setting's when another app has that one.
  const launcher = useWindowHotkey("launcher", values?.launcherHotkey ?? "");
  const launcherHint = hotkeyHint(launcher.inUse);
  return (
    <SectionState>
      <Card>
        <SettingRow k="launcherHotkey" description={<>{STUDIO_SETTINGS.launcherHotkey.description}<HotkeyStatus k="launcherHotkey" held={launcher} /></>} />
        <Row label="Open the launcher" description={windows.native ? (launcherHint ? `${launcherHint} opens it from any app.` : "It has no shortcut: set one above.") : "In a browser it opens as a plain window."} testId="setting-launcher-show" indent>
          <Button type="button" size="sm" variant="outline" onClick={() => void windows.open(LAUNCHER_WINDOW_ID, launcherWindowOptions(launcher.inUse))}>Open launcher</Button>
        </Row>
      </Card>
    </SectionState>
  );
}

function JevSection() {
  return (
    <SectionState>
      <Card>
        <SettingRow k="decisions_jevProvider" />
        <JevConnection bare />
        <FallbackModel bare />
        <Disclosure label="Your own endpoint" testId="settings-jev-endpoint">
          <SettingRow k="decisions_customJevEndpoint" />
          <SettingRow k="decisions_customJevModel" />
          <SettingRow k="decisions_customJevHeaders" />
          <SettingRow k="decisions_customJevApiKeyCommand" description={<>{STUDIO_SETTINGS.decisions_customJevApiKeyCommand.description} Or set Your own endpoint's API key under API keys.</>} />
        </Disclosure>
      </Card>
    </SectionState>
  );
}

function ImagesSection() {
  return (
    <SectionState>
      <Card>
        <SettingRow k="imageGenProvider" />
        <SettingRow k="imageGenOpenaiModel" />
        <SettingRow k="imageGenGoogleModel" />
      </Card>
    </SectionState>
  );
}

function AdvancedSection() {
  return (
    <SectionState>
      <Card>
        <Row label={STUDIO_SETTINGS.decisions_batchConfidence.label} description={STUDIO_SETTINGS.decisions_batchConfidence.description} testId="setting-decisions_batchConfidence">
          <SettingControl k="decisions_batchConfidence" />
        </Row>
        <SubHeading>Local AI gateway</SubHeading>
        <SettingRow k="localAiEndpoint" />
        <SettingRow k="localAiTextModel" />
        <SettingRow k="localAiTranscribeModel" />
      </Card>
    </SectionState>
  );
}

const SECTIONS = { voice: VoiceSection, recordings: RecordingsSection, replies: RepliesSection, threads: ThreadsSection, windows: WindowsSection, jev: JevSection, images: ImagesSection, advanced: AdvancedSection };

/**
 * Studio's settings sections, in order (Profiles after Threads); then Skill registry, Phone notifications, API keys, Agent context and Bring things over from bb.
 * Windows shows only on a BB that can open plugin windows.
 */
export function registerSettingsApp(app: PluginAppBuilder, windows: boolean = hasHostWindows): void {
  for (const group of SETTINGS_GROUPS) {
    if (group.id === "windows" && !windows) continue;
    app.slots.settingsSection({ id: `settings-${group.id}`, title: group.title, component: SECTIONS[group.id] });
  }
  app.slots.settingsSection({ id: "skills-registry", title: "Skill registry", component: SkillsRegistrySection });
  app.slots.settingsSection({ id: "mobile-push", title: "Phone notifications", component: PushSection });
  // "At the desk" heartbeat for the Mobile plugin's "Hold phone notifications while I'm at my Mac".
  app.slots.experimental_appOverlay?.({ id: "desk-presence", component: DeskPresenceOverlay });
  app.slots.settingsSection({ id: "api-keys", title: "API keys", component: ApiKeysSection });
  app.slots.settingsSection({ id: "agent-context", title: "Agent context", component: AgentContextSection });
}
