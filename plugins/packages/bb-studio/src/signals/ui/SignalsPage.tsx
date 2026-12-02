// The Signals page: each source with its health (on or off, connected, last
// event, lag, today's events by result) and the recent-events log with the
// result each event got. Opened from Home's header.
import { useCallback, useState } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { errorMessage, relativeTime, shortDateTime } from "../../kit/format";
import { Icon } from "../../kit/ui/icon";
import { Switch } from "../../settings/ui/controls";
import { BotPageEmpty, BotPageLayout } from "../../ui/bot-page";
import { useCall, useLive } from "../../ui/live";
import { SIGNALS_CHANGED_CHANNEL, type SignalsEvent, type SignalsSource } from "../contract";

const RESULTS = ["wake", "card", "digest", "drop", "limited", "pending"] as const;

export function lagText(ms: number | null): string {
  if (ms == null) return "–";
  if (ms < 1000) return "<1s";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 3_600_000)}h`;
}

/** The source's state in a word, and its tone. */
export function health(source: SignalsSource): { label: string; tone: "ok" | "warn" | "bad" | "off" } {
  if (source.error) return { label: "Config error", tone: "bad" };
  if (!source.enabled) return { label: "Off", tone: "off" };
  if (source.alerts.includes("down") || source.status === "stopped") return { label: "Down", tone: "bad" };
  if (source.status === "backoff") return { label: "Restarting", tone: "warn" };
  if (source.alerts.includes("silent")) return { label: "Silent", tone: "warn" };
  if (source.alerts.includes("limited")) return { label: "Rate limited", tone: "warn" };
  if (source.mode === "push") return source.connected ? { label: "Connected", tone: "ok" } : { label: "Connecting", tone: "warn" };
  if (source.status === "running") return { label: "Running", tone: "ok" };
  return source.failures ? { label: `${source.failures} failed`, tone: "warn" } : { label: "Waiting", tone: "ok" };
}

const TONE: Record<ReturnType<typeof health>["tone"], string> = { ok: "bg-success", warn: "bg-warning", bad: "bg-destructive", off: "bg-muted-foreground/40" };

export function todayText(today: Record<string, number>): string {
  const parts = RESULTS.filter((result) => today[result]).map((result) => `${today[result]} ${result}`);
  return parts.length ? parts.join(" · ") : "None today";
}

export default function SignalsPage() {
  const [source, setSource] = useState<string | null>(null);
  const overview = useLive("signals.overview", source ? { source, limit: 200 } : { limit: 200 }, { pollMs: 30_000 });
  const call = useCall();
  const { refresh } = overview;
  const [error, setError] = useState<string | null>(null);
  useRealtime(SIGNALS_CHANGED_CHANNEL, useCallback(() => { refresh(); }, [refresh]));

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try { await work(); } catch (caught) { setError(errorMessage(caught)); }
    refresh();
  };
  const data = overview.data;
  const now = Date.now();

  return (
    <BotPageLayout title="Signals" testId="signals-page" actions={
      <button type="button" data-testid="signals-reload" onClick={() => void run(() => call("signals.reload", {}))}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground">
        <Icon name="RotateCcw" className="size-3.5" />Reload
      </button>
    }>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {overview.error ? <p role="alert" className="text-sm text-destructive">{overview.error}</p> : null}
      <section aria-label="Sources" data-testid="signals-sources" className="flex flex-col">
        <h2 className="mb-2 text-sm font-medium">Sources</h2>
        {data && !data.sources.length ? (
          <BotPageEmpty title="No sources" hint={<span className="font-mono text-xs">{data.root}/sources</span>} testId="signals-empty" />
        ) : null}
        {data?.sources.map((entry) => {
          const state = health(entry);
          const selected = source === entry.id;
          return (
            <div key={entry.id} data-testid="signals-source" data-source={entry.id}
              className={`flex items-center gap-3 rounded-md px-2.5 py-2.5 ${selected ? "bg-state-selected" : "hover:bg-state-hover"}`}>
              <span aria-hidden className={`size-2 shrink-0 rounded-full ${TONE[state.tone]}`} />
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setSource(selected ? null : entry.id)} aria-pressed={selected}>
                <div className="flex items-baseline gap-2 text-[13px]">
                  <span className="truncate font-medium">{entry.name}</span>
                  <span className="text-xs text-muted-foreground">{entry.mode ?? "?"}</span>
                  <span className="text-xs text-muted-foreground" data-testid="signals-health">{state.label}</span>
                </div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">
                  {entry.error ?? [
                    entry.lastEventAt ? `Last event ${relativeTime(entry.lastEventAt, now)}` : "No events",
                    `Lag ${lagText(entry.lagMs)}`,
                    todayText(entry.today),
                    ...(entry.note ? [entry.note] : []),
                  ].join(" · ")}
                </div>
              </button>
              {entry.enabled && !entry.error ? (
                <button type="button" onClick={() => void run(() => call("signals.restart", { id: entry.id }))} aria-label={`Restart ${entry.name}`}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground">
                  <Icon name="RotateCcw" className="size-3.5" />
                </button>
              ) : null}
              <Switch checked={entry.enabled} label={`${entry.name} on`} disabled={!!entry.error && !entry.enabled}
                onChange={(next) => void run(() => call("signals.setEnabled", { id: entry.id, enabled: next }))} />
            </div>
          );
        })}
      </section>
      <section aria-label="Recent events" data-testid="signals-events" className="flex flex-col">
        <h2 className="mb-2 text-sm font-medium">{source ? `Recent events · ${data?.sources.find((entry) => entry.id === source)?.name ?? source}` : "Recent events"}</h2>
        {data && !data.events.length ? <BotPageEmpty title="No events" /> : null}
        <div className="flex flex-col">
          {data?.events.map((event) => <EventRow key={`${event.source}:${event.id}`} event={event} name={data.sources.find((entry) => entry.id === event.source)?.name ?? event.source} />)}
        </div>
      </section>
    </BotPageLayout>
  );
}

function EventRow({ event, name }: { event: SignalsEvent; name: string }) {
  const result = event.result ?? "pending";
  const waiting = event.status === "held" ? "held" : event.status === "queued" ? "queued" : event.status === "failed" ? "failed" : null;
  return (
    <div data-testid="signals-event" className="grid grid-cols-[88px_110px_1fr_auto] items-baseline gap-3 border-b border-border/60 px-2.5 py-1.5 text-[12.5px]">
      <span className="text-xs text-muted-foreground" title={shortDateTime(event.receivedAt)}>{shortDateTime(event.receivedAt)}</span>
      <span className="truncate text-xs text-muted-foreground">{name} · {event.kind}</span>
      <span className="min-w-0 truncate" title={event.summary}>{event.summary}{event.note ? <span className="text-muted-foreground"> · {event.note}</span> : null}</span>
      <span className="text-xs" data-testid="signals-event-result">
        {result}{event.priority === "urgent" ? " · urgent" : ""}{waiting ? <span className={waiting === "failed" ? "text-destructive" : "text-muted-foreground"}> · {waiting}</span> : null}
      </span>
    </div>
  );
}
