// A Bot's Scheduled page (`studio/automations`): its check-ins, reminders,
// watchers and runners (`loops.scheduled`), with New.
import { useMemo, useState } from "react";
import { useNow } from "../../kit/app/visible-poll";
import type { BotView } from "../../contract";
import { BotPageEmpty, BotPageGroup, BotPageLayout, BotPageMore, BotPageRow, BotPageToolbar, foldRows, noMatch, useBotPageQuery, useRowOpen } from "../bot-page";
import { useLive } from "../live";
import { SCHEDULED_ICON, scheduledMeta, useTodosZone } from "./scheduled-model";
import { NewAutomationMenu, newKinds, useAutomationEditor, useAutomations } from "../bot/Automations";

export function ScheduledPage({ view }: { view: BotView }) {
  const bot = view.bot!;
  const zone = useTodosZone();
  const rowOpen = useRowOpen();
  const scheduledList = useLive("loops.scheduled", {}, { pollMs: 60_000 });
  const automationList = useAutomations(bot.id);
  const editor = useAutomationEditor(bot.id, automationList.data?.automations ?? [], () => { automationList.refresh(); scheduledList.refresh(); });
  const [query, setQuery] = useBotPageQuery();
  const [unfolded, setUnfolded] = useState(false);
  const now = useNow(60_000);
  const searching = !!query.trim();

  const scheduled = useMemo(() => (scheduledList.data?.items ?? []).filter((item) => item.source === "automation" && item.botId === bot.id && (!searching || item.title.toLowerCase().includes(query.trim().toLowerCase()))),
    [scheduledList.data, bot.id, query]); // eslint-disable-line react-hooks/exhaustive-deps
  const autoById = new Map((automationList.data?.automations ?? []).map((each) => [each.id, each]));
  const ready = !!scheduledList.data || !!scheduledList.error;
  const scheduledRows = foldRows(scheduled, unfolded);
  const anyScheduled = (scheduledList.data?.items ?? []).some((item) => item.source === "automation" && item.botId === bot.id);

  return (
    <BotPageLayout testId="scheduled-page" title="Scheduled" bot={bot.name} botId={bot.id}
      toolbar={<BotPageToolbar search={{ value: query, onChange: setQuery, placeholder: "Search scheduled" }}
        newAction={<NewAutomationMenu kinds={newKinds(bot.kind === "external")} disabled={bot.state !== "active"} onPick={editor.openNew} />} />}>
      {ready ? (
        <BotPageGroup title="Scheduled" count={scheduled.length} testId="tasks-scheduled">
          {editor.error ? <p role="alert" className="pb-2 text-xs text-destructive">{editor.error}</p> : null}
          {scheduledList.error && !scheduledList.data ? <p role="alert" data-testid="scheduled-error" className="pb-2 text-xs text-destructive">{scheduledList.error}</p> : null}
          {scheduledRows.shown.map((item) => {
            const auto = autoById.get(item.id);
            const targetLabel = auto && (auto.kind === "checkin" || auto.kind === "reminder") && auto.target !== "main" ? (auto.targetName || auto.target) : null;
            const meta = targetLabel ? `${scheduledMeta(item, now, zone)} · ${targetLabel}` : scheduledMeta(item, now, zone);
            return (
              <BotPageRow key={item.key} testId="scheduled-row" data={{ "data-scheduled": item.key }} icon={SCHEDULED_ICON[item.kind]} muted={item.state === "paused"}
                title={item.title} titleText={item.title} meta={meta} {...rowOpen(item.link, item.title)} />
            );
          })}
          {!scheduled.length && !(scheduledList.error && !scheduledList.data) ? <BotPageEmpty testId="scheduled-empty" {...(searching && anyScheduled ? { title: noMatch("scheduled items", query) } : { title: "Nothing scheduled yet", hint: "Add a reminder or a check-in with New." })} /> : null}
          {scheduledRows.more ? <BotPageMore count={scheduledRows.more} group="Scheduled" testId="tasks-more" onOpen={() => setUnfolded(true)} /> : null}
        </BotPageGroup>
      ) : null}
      {editor.dialogs}
    </BotPageLayout>
  );
}
