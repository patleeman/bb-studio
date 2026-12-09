import { useEffect, useMemo, useState } from "react";
import { openAppPath } from "../../kit/app/index";
import { Icon } from "../../kit/ui/icon";
import { useOpenLink } from "../../links/open";
import { useLive } from "../../ui/live";
import type { ActivityLogEvent, ActivityLogEventType } from "../contract";
import { formatTimeHM, threadTranscriptPath } from "./format";

const SEARCH_DEBOUNCE_MS = 200;

const TYPE_PILL: Record<ActivityLogEventType, string> = {
  SHIP: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  NEED: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  WORK: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  FEED: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  ROUT: "bg-muted text-muted-foreground",
};

export function ActivityLog() {
  const [selectedArea, setSelectedArea] = useState<string>("all");
  const [query, setQuery] = useState<string>("");
  const [debouncedQuery, setDebouncedQuery] = useState<string>("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const open = useOpenLink();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const live = useLive(
    "areas.activityLog",
    {
      ...(selectedArea !== "all" ? { area: selectedArea } : {}),
      ...(debouncedQuery ? { query: debouncedQuery } : {}),
      limit: 150,
    },
    { pollMs: 20_000 },
  );

  const areaChips = useMemo(() => {
    const names = new Map<string, string>();
    for (const area of live.data?.areas ?? []) {
      names.set(area.id, area.name);
    }
    for (const ev of live.data?.events ?? []) {
      if (ev.areaId && !names.has(ev.areaId)) names.set(ev.areaId, ev.areaName);
    }
    return [...names.entries()].map(([id, name]) => ({ id, name }));
  }, [live.data]);

  const events = useMemo(() => {
    const raw = live.data?.events ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return raw;
    return raw.filter((event) =>
      [event.type, event.areaName, event.threadTitle ?? "", event.summary, ...event.bullets, ...Object.values(event.meta)]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [live.data, query]);

  const jumpToTranscript = (event: ActivityLogEvent) => {
    if (!event.threadId) return;
    if (event.messageSeq != null) {
      openAppPath(threadTranscriptPath(event.threadId, event.messageSeq));
    } else {
      void open(`/threads/${encodeURIComponent(event.threadId)}`, {
        source: "botPage",
        title: event.threadTitle ?? event.areaName,
      });
    }
  };

  return (
    <div data-testid="activity-log" className="mx-auto flex w-full max-w-5xl flex-col px-4 pt-2 pb-12">
      {/* Toolbar: Area filter chips + search box */}
      <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-border pb-2.5">
        <div role="group" aria-label="Area filter" className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="log-area-chip-all"
            aria-pressed={selectedArea === "all"}
            onClick={() => setSelectedArea("all")}
            className={`h-6 rounded-md px-2 text-xs font-medium transition-colors ${
              selectedArea === "all"
                ? "bg-foreground text-background"
                : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
            }`}
          >
            All
          </button>
          {areaChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              data-testid={`log-area-chip-${chip.id}`}
              aria-pressed={selectedArea === chip.id}
              onClick={() => setSelectedArea(chip.id)}
              className={`h-6 rounded-md px-2 text-xs font-medium transition-colors ${
                selectedArea === chip.id
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
              }`}
            >
              {chip.name}
            </button>
          ))}
        </div>

        <div className="relative ml-auto flex min-w-[220px] flex-1 items-center sm:max-w-xs">
          <Icon name="Search" className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
          <input
            type="search"
            value={query}
            data-testid="log-search-input"
            placeholder="Filter by text, area, or thread…"
            onChange={(event) => setQuery(event.target.value)}
            className="h-7 w-full rounded-md border border-border bg-card pr-7 pl-7 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="absolute right-1.5 inline-flex size-4 items-center justify-center text-muted-foreground hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
            </button>
          ) : null}
        </div>
      </div>

      {live.error ? (
        <p role="alert" data-testid="log-error" className="mb-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {live.error}
        </p>
      ) : null}

      {live.loading && !live.data ? (
        <div className="py-10 text-center text-xs text-muted-foreground">Loading activity…</div>
      ) : !live.error && events.length === 0 ? (
        <div data-testid="log-empty" className="py-10 text-center text-xs text-muted-foreground">
          No matching activity
        </div>
      ) : events.length > 0 ? (
        <div data-testid="log-rows" className="overflow-hidden rounded-lg border border-border bg-background/85 backdrop-blur-xl divide-y divide-border/70">
          {events.map((event) => {
            const expanded = expandedId === event.id;
            const time = formatTimeHM(event.at);
            const metaEntries = Object.entries(event.meta);
            return (
              <div key={event.id} data-testid={`log-row-${event.id}`}>
                <button
                  type="button"
                  data-testid={`log-row-toggle-${event.id}`}
                  aria-expanded={expanded}
                  onClick={() => setExpandedId(expanded ? null : event.id)}
                  className="flex w-full items-center gap-2.5 px-1.5 py-1.5 text-left text-xs hover:bg-state-hover"
                >
                  <span className="w-11 shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">{time}</span>
                  <span className={`w-11 shrink-0 rounded px-1.5 py-0.5 text-center font-mono text-[10px] font-semibold tracking-wide ${TYPE_PILL[event.type]}`}>
                    {event.type}
                  </span>
                  <span className="w-28 shrink-0 truncate font-medium text-foreground">{event.areaName}</span>
                  <span className="w-36 shrink-0 truncate text-muted-foreground">{event.threadTitle ?? "—"}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground/90">{event.summary}</span>
                </button>

                {expanded ? (
                  <div data-testid={`log-row-detail-${event.id}`} className="bg-muted/30 px-3 py-2.5 pl-14 text-xs">
                    {event.bullets.length > 0 ? (
                      <ul className="mb-2 space-y-1 text-foreground/90">
                        {event.bullets.map((bullet, idx) => (
                          <li key={idx} className="flex items-start gap-2">
                            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden="true" />
                            <span>{bullet}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-muted-foreground">
                      {metaEntries.map(([key, value]) => (
                        <span key={key}>
                          <span className="font-medium text-foreground/75">{key}:</span> {value}
                        </span>
                      ))}
                      {event.threadId ? (
                        <button
                          type="button"
                          data-testid={`log-jump-${event.id}`}
                          onClick={() => jumpToTranscript(event)}
                          className="ml-auto inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-state-hover"
                        >
                          <span>Jump to transcript at {time}</span>
                          <Icon name="ArrowUpRight" className="size-3" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
