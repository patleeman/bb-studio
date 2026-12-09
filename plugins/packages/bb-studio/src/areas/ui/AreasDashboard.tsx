import { useCallback, useEffect, useRef, useState } from "react";
import { openAppPath } from "../../kit/app/index";
import { Icon } from "../../kit/ui/icon";
import { errorMessage } from "../../kit/format";
import { useOpenLink } from "../../links/open";
import { useCall, useLive } from "../../ui/live";
import type {
  DashboardArea,
  DashboardFeedItem,
  DashboardFinishedItem,
  DashboardMachine,
  DashboardNextPill,
  DashboardProvider,
  DashboardThread,
} from "../contract";
import { formatTimeHM, threadTranscriptPath } from "./format";

export interface AreasDashboardProps {
  botId?: string;
}

const AREA_DOT: Record<DashboardArea["status"], string> = {
  ok: "bg-emerald-500",
  flagged: "bg-amber-500",
  broken: "bg-rose-500",
  unknown: "bg-muted-foreground/50",
};

const MACHINE_DOT: Record<DashboardMachine["status"], string> = {
  healthy: "bg-emerald-500",
  idle: "bg-muted-foreground/50",
  offline: "bg-rose-500",
};

const PROVIDER_BAR: Record<DashboardProvider["status"], string> = {
  primary: "bg-emerald-500",
  ready: "bg-sky-500",
  steered: "bg-amber-500",
  limited: "bg-rose-500",
  cooldown: "bg-amber-500",
  offline: "bg-muted-foreground/40",
};

const THREAD_BADGE: Record<DashboardThread["status"], { label: string; cls: string; dot: string }> = {
  "needs-input": { label: "Needs input", cls: "bg-amber-500/15 text-amber-600 dark:text-amber-400", dot: "bg-amber-500" },
  working: { label: "Working", cls: "bg-sky-500/15 text-sky-600 dark:text-sky-400", dot: "bg-sky-500" },
  failed: { label: "Failed", cls: "bg-rose-500/15 text-rose-600 dark:text-rose-400", dot: "bg-rose-500" },
  idle: { label: "Idle", cls: "bg-muted text-muted-foreground", dot: "bg-muted-foreground/50" },
};

const SUBAGENT_DOT: Record<"running" | "needs-you" | "failed" | "done", string> = {
  running: "bg-sky-500",
  "needs-you": "bg-amber-500",
  failed: "bg-rose-500",
  done: "bg-emerald-500",
};

export function AreasDashboard({ botId }: AreasDashboardProps) {
  const live = useLive("areas.dashboard", botId ? { botId } : {}, { pollMs: 30_000 });
  const call = useCall();
  const open = useOpenLink();
  const [error, setError] = useState<string | null>(null);
  const [expandedQuiet, setExpandedQuiet] = useState<Record<string, boolean>>({});
  const [finishedOpen, setFinishedOpen] = useState<Record<string, boolean>>({});
  const [pinBusy, setPinBusy] = useState<Record<string, boolean>>({});
  const [doneBusy, setDoneBusy] = useState<Record<string, boolean>>({});

  const openThread = useCallback(
    (threadId: string, title: string, messageSeq: number | null = null) => {
      if (messageSeq != null) {
        openAppPath(threadTranscriptPath(threadId, messageSeq));
      } else {
        void open(`/threads/${encodeURIComponent(threadId)}`, { source: "botPage", title });
      }
    },
    [open],
  );

  const openHref = useCallback(
    (href: string, title: string) => {
      void open(href, { source: "botPage", title });
    },
    [open],
  );

  const togglePin = useCallback(
    async (area: DashboardArea) => {
      setError(null);
      setPinBusy((prev) => ({ ...prev, [area.id]: true }));
      try {
        await call("areas.pin", { areaId: area.id, pinned: !area.pinned });
        live.refresh();
      } catch (caught) {
        setError(errorMessage(caught));
      } finally {
        setPinBusy((prev) => ({ ...prev, [area.id]: false }));
      }
    },
    [call, live],
  );

  const markFeedDone = useCallback(
    async (item: DashboardFeedItem) => {
      setError(null);
      setDoneBusy((prev) => ({ ...prev, [item.id]: true }));
      try {
        await call("feed.done", { id: item.id });
        live.refresh();
      } catch (caught) {
        setError(errorMessage(caught));
      } finally {
        setDoneBusy((prev) => ({ ...prev, [item.id]: false }));
      }
    },
    [call, live],
  );

  const sendToThread = useCallback(
    async (thread: DashboardThread, text: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      setError(null);
      try {
        const result = await call("areas.send", { threadId: thread.threadId, text: trimmed });
        openThread(thread.threadId, thread.title, result.messageSeq ?? thread.messageSeq);
        live.refresh();
        return true;
      } catch (caught) {
        setError(errorMessage(caught));
        return false;
      }
    },
    [call, live, openThread],
  );

  const displayError = error ?? live.error;
  const areas = live.data?.areas ?? [];
  const generalFeed = live.data?.generalFeed ?? [];
  const activeAreas = areas.filter((a) => !a.quiet);
  const quietAreas = areas.filter((a) => a.quiet);

  return (
    <div data-testid="areas-dashboard" className="mx-auto flex w-full max-w-4xl flex-col px-4 pt-2 pb-12">
      {displayError ? (
        <p role="alert" data-testid="areas-error" className="mb-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {displayError}
        </p>
      ) : null}

      {live.loading && !live.data ? (
        <div data-testid="areas-loading" className="py-10 text-center text-xs text-muted-foreground">
          Loading areas…
        </div>
      ) : null}

      <div className="flex flex-col gap-3">
        {activeAreas.map((area) => (
          <AreaBand
            key={area.id}
            area={area}
            pinBusy={!!pinBusy[area.id]}
            doneBusy={doneBusy}
            finishedExpanded={!!finishedOpen[area.id]}
            onTogglePin={() => void togglePin(area)}
            onToggleFinished={() => setFinishedOpen((prev) => ({ ...prev, [area.id]: !prev[area.id] }))}
            onOpenThread={openThread}
            onOpenHref={openHref}
            onMarkFeedDone={(item) => void markFeedDone(item)}
            onSend={sendToThread}
          />
        ))}

        {generalFeed.length > 0 ? (
          <section data-testid="areas-general-feed" className="overflow-hidden rounded-lg border border-border bg-background/85 backdrop-blur-xl">
            <div className="flex items-center gap-2 border-b border-border bg-muted/20 px-4 py-2.5">
              <span className="size-2 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-foreground">Briefs &amp; General</h2>
              <span className="text-xs text-muted-foreground tabular-nums">{generalFeed.length}</span>
            </div>
            <div className="px-4 py-3">
              <FeedBullets
                items={generalFeed}
                doneBusy={doneBusy}
                onDone={(item) => void markFeedDone(item)}
                onOpen={openHref}
              />
            </div>
          </section>
        ) : null}

        {quietAreas.length > 0 ? (
          <section data-testid="areas-quiet-section" className="rounded-lg border border-border bg-background/85 px-5 py-3 backdrop-blur-xl">
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              Quiet ({quietAreas.length})
            </div>
            <div className="divide-y divide-border/60">
              {quietAreas.map((area) => {
                const expanded = !!expandedQuiet[area.id];
                return (
                  <div key={area.id} data-testid={`area-band-${area.id}`} data-quiet="true" className="py-1.5">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid={`area-quiet-toggle-${area.id}`}
                        aria-expanded={expanded}
                        onClick={() => setExpandedQuiet((prev) => ({ ...prev, [area.id]: !prev[area.id] }))}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded py-0.5 text-left hover:bg-state-hover"
                      >
                        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className={`size-2 shrink-0 rounded-full ${AREA_DOT[area.status]}`} aria-hidden="true" />
                        <span className="truncate text-[13px] font-medium text-foreground">{area.name}</span>
                        {area.covers ? <span className="truncate text-xs text-muted-foreground">{area.covers}</span> : null}
                      </button>
                      <PinButton area={area} busy={!!pinBusy[area.id]} onClick={() => void togglePin(area)} />
                    </div>
                    {expanded ? (
                      <div className="mt-2 pl-6">
                        {area.bullets.length > 0 ? (
                          <ul className="space-y-1 text-xs text-muted-foreground">
                            {area.bullets.map((bullet, idx) => (
                              <li key={idx} className="flex items-start gap-2">
                                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden="true" />
                                <span>{bullet}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-xs text-muted-foreground">Quiet</p>
                        )}
                        {area.recentlyFinished.length > 0 ? (
                          <RecentlyFinishedSection
                            areaId={area.id}
                            items={area.recentlyFinished}
                            expanded={!!finishedOpen[area.id]}
                            onToggle={() => setFinishedOpen((prev) => ({ ...prev, [area.id]: !prev[area.id] }))}
                            onOpenThread={openThread}
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

function PinButton({ area, busy, onClick }: { area: DashboardArea; busy: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      data-testid={`area-pin-${area.id}`}
      aria-label={area.pinned ? `Unpin ${area.name}` : `Pin ${area.name}`}
      aria-pressed={area.pinned}
      disabled={busy}
      onClick={onClick}
      className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-state-hover disabled:opacity-40 ${
        area.pinned ? "text-primary" : "text-muted-foreground/60 hover:text-foreground"
      }`}
    >
      <Icon name="Pin" className="size-3.5" />
    </button>
  );
}

interface AreaBandProps {
  area: DashboardArea;
  pinBusy: boolean;
  doneBusy: Record<string, boolean>;
  finishedExpanded: boolean;
  onTogglePin(): void;
  onToggleFinished(): void;
  onOpenThread(threadId: string, title: string, messageSeq: number | null): void;
  onOpenHref(href: string, title: string): void;
  onMarkFeedDone(item: DashboardFeedItem): void;
  onSend(thread: DashboardThread, text: string): Promise<boolean>;
}

function AreaBand({
  area,
  pinBusy,
  doneBusy,
  finishedExpanded,
  onTogglePin,
  onToggleFinished,
  onOpenThread,
  onOpenHref,
  onMarkFeedDone,
  onSend,
}: AreaBandProps) {
  return (
    <section data-testid={`area-band-${area.id}`} data-kind={area.kind} className="overflow-hidden rounded-lg border border-border bg-background/85 backdrop-blur-xl">
      <div className="flex items-center gap-2 border-b border-border bg-muted/20 px-4 py-2.5">
        <span className={`size-2 shrink-0 rounded-full ${AREA_DOT[area.status]}`} aria-hidden="true" />
        <h2 className="text-sm font-semibold text-foreground">{area.name}</h2>
        {area.needsYouCount > 0 ? (
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 tabular-nums dark:text-amber-400">
            {area.needsYouCount} needs input
          </span>
        ) : null}
        {area.activeCount > 0 ? (
          <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-600 tabular-nums dark:text-sky-400">
            {area.activeCount} working
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1.5">
          <PinButton area={area} busy={pinBusy} onClick={onTogglePin} />
        </span>
      </div>

      <div className="space-y-3.5 px-4 py-3.5">
      {/* Systems domain interior: Machines + Providers */}
      {area.kind === "systems" ? (
        <SystemsInterior machines={area.machines ?? []} providers={area.providers ?? []} />
      ) : null}

      {/* Content/website domain interior: Feed items lead */}
      {area.kind === "content" && area.feedItems.length > 0 ? (
        <div>
          <FeedBullets items={area.feedItems} doneBusy={doneBusy} onDone={onMarkFeedDone} onOpen={onOpenHref} />
        </div>
      ) : null}

      {/* Area status bullets (when no threads already cover them) */}
      {area.bullets.length > 0 && area.threads.length === 0 ? (
        <ul className="space-y-1 text-[13px] text-foreground/90">
          {area.bullets.slice(0, 2).map((bullet, idx) => (
            <li key={idx} className="flex items-start gap-2">
              <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${AREA_DOT[area.status]}`} aria-hidden="true" />
              <span className="line-clamp-1">{bullet}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {/* Top-level threads with ::next pills + expanding composer + nested subagents */}
      {area.threads.length > 0 ? (
        <div className="space-y-2.5">
          {area.threads.map((thread, idx) => (
            <ThreadBlock
              key={thread.threadId}
              thread={thread}
              compact={idx > 0 && thread.status !== "needs-input" && thread.status !== "working"}
              onOpenThread={onOpenThread}
              onSend={onSend}
            />
          ))}
        </div>
      ) : null}

      {/* Non-content areas can still surface matched open Feed items */}
      {area.kind !== "content" && area.feedItems.length > 0 ? (
        <div>
          <FeedBullets items={area.feedItems} doneBusy={doneBusy} onDone={onMarkFeedDone} onOpen={onOpenHref} />
        </div>
      ) : null}

      {/* Collapsible Recently finished */}
      {area.recentlyFinished.length > 0 ? (
        <RecentlyFinishedSection
          areaId={area.id}
          items={area.recentlyFinished}
          expanded={finishedExpanded}
          onToggle={onToggleFinished}
          onOpenThread={onOpenThread}
        />
      ) : null}
      </div>
    </section>
  );
}

function SystemsInterior({ machines, providers }: { machines: DashboardMachine[]; providers: DashboardProvider[] }) {
  if (!machines.length && !providers.length) return null;
  return (
    <div data-testid="systems-interior" className="mb-3 grid gap-4 @xl/bot-page:grid-cols-2">
      {machines.length > 0 ? (
        <div>
          <div className="mb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Machines</div>
          <ul className="space-y-1 text-[13px]">
            {machines.map((machine) => (
              <li key={machine.id} data-testid={`machine-row-${machine.id}`} className="flex items-center gap-2">
                <span className={`size-2 shrink-0 rounded-full ${MACHINE_DOT[machine.status]}`} aria-hidden="true" />
                <span className="font-medium text-foreground">{machine.name}</span>
                <span className="text-xs text-muted-foreground">{machine.note ?? machine.status}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {providers.length > 0 ? (
        <div>
          <div className="mb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Providers</div>
          <ul className="space-y-1.5 text-[13px]">
            {providers.map((provider) => {
              const pct = provider.usagePercent != null ? Math.max(0, Math.min(100, Math.round(provider.usagePercent))) : null;
              return (
                <li key={provider.key} data-testid={`provider-row-${provider.key}`} className="flex items-center gap-2">
                  <span className={`size-2 shrink-0 rounded-full ${PROVIDER_BAR[provider.status]}`} aria-hidden="true" />
                  <span className="min-w-0 truncate font-medium text-foreground">{provider.label}</span>
                  {pct != null ? (
                    <span className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                      <span className={`block h-full rounded-full ${PROVIDER_BAR[provider.status]}`} style={{ width: `${pct}%` }} />
                    </span>
                  ) : null}
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {pct != null ? `${pct}%` : ""}
                    {pct != null && provider.note ? " · " : ""}
                    {provider.note ?? ""}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function ThreadBlock({
  thread,
  compact = false,
  onOpenThread,
  onSend,
}: {
  thread: DashboardThread;
  compact?: boolean;
  onOpenThread(threadId: string, title: string, messageSeq: number | null): void;
  onSend(thread: DashboardThread, text: string): Promise<boolean>;
}) {
  const badge = THREAD_BADGE[thread.status];
  if (compact) {
    return (
      <div data-testid={`area-thread-${thread.threadId}`} className="flex items-center gap-2 border-t border-border/60 pt-2 text-xs">
        <button
          type="button"
          data-testid={`area-thread-open-${thread.threadId}`}
          onClick={() => onOpenThread(thread.threadId, thread.title, thread.messageSeq)}
          className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground hover:text-primary hover:underline"
        >
          <span className={`size-1.5 shrink-0 rounded-full ${badge.dot}`} aria-hidden="true" />
          <span>{thread.title}</span>
        </button>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{thread.summaryBullets[0] ?? "Idle"}</span>
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70">{formatTimeHM(thread.updatedAt)}</span>
      </div>
    );
  }
  const [replyOpen, setReplyOpen] = useState(false);
  const showComposer = thread.status === "needs-input" || replyOpen;
  const primaryLine = thread.needsReason || thread.summaryBullets[0] || null;
  return (
    <div data-testid={`area-thread-${thread.threadId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid={`area-thread-open-${thread.threadId}`}
          onClick={() => onOpenThread(thread.threadId, thread.title, thread.messageSeq)}
          className="inline-flex min-w-0 items-center gap-1.5 text-left text-[13px] font-medium text-foreground hover:text-primary hover:underline"
        >
          <span className={`size-2 shrink-0 rounded-full ${badge.dot}`} aria-hidden="true" />
          <span className="truncate">{thread.title}</span>
        </button>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}>{badge.label}</span>
        {thread.hostName ? <span className="text-[11px] text-muted-foreground">{thread.hostName}</span> : null}
        {thread.modelName ? <span className="text-[11px] text-muted-foreground">{thread.modelName}</span> : null}
        {!showComposer ? (
          <button
            type="button"
            data-testid={`area-thread-reply-toggle-${thread.threadId}`}
            onClick={() => setReplyOpen(true)}
            className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            Reply
          </button>
        ) : null}
      </div>

      {primaryLine ? (
        <p className="mt-1 line-clamp-1 pl-3.5 text-[12.5px] text-muted-foreground">
          {primaryLine}
        </p>
      ) : null}

      {/* ::next quick-reply pills + expanding composer: expanded for needs-input or on Reply click */}
      {showComposer ? (
        <ThreadComposer
          thread={thread}
          onSend={onSend}
        />
      ) : null}

      {/* Nested subagents/workers quietly beneath their parent top-level thread */}
      {thread.subagents.length > 0 ? (
        <ul data-testid={`area-subagents-${thread.threadId}`} className="mt-2 space-y-1 border-l border-border pl-3">
          {thread.subagents.map((sub) => (
            <li key={sub.threadId} className="flex items-center gap-2 text-xs">
              <span className={`size-1.5 shrink-0 rounded-full ${SUBAGENT_DOT[sub.status]}`} aria-hidden="true" />
              <button
                type="button"
                data-testid={`area-subagent-open-${sub.threadId}`}
                onClick={() => onOpenThread(sub.threadId, sub.title, sub.messageSeq)}
                className="min-w-0 truncate text-left text-muted-foreground hover:text-foreground hover:underline"
              >
                {sub.title}
              </button>
              {sub.branch ? <span className="truncate font-mono text-[11px] text-muted-foreground/70">{sub.branch}</span> : null}
              <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground/70">{formatTimeHM(sub.updatedAt)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ThreadComposer({
  thread,
  onSend,
}: {
  thread: DashboardThread;
  onSend(thread: DashboardThread, text: string): Promise<boolean>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (expanded) inputRef.current?.focus();
  }, [expanded]);

  const submit = async (text: string) => {
    const clean = text.trim();
    if (!clean || sending) return;
    setSending(true);
    try {
      const ok = await onSend(thread, clean);
      if (ok) {
        setDraft("");
        setExpanded(false);
      }
    } finally {
      setSending(false);
    }
  };

  const pillClick = (pill: DashboardNextPill) => {
    void submit(`${pill.emoji} ${pill.label}`.trim());
  };

  return (
    <div className="mt-2 max-w-xl pl-3.5">
      {thread.nextPills.length > 0 ? (
        <div data-testid={`area-next-pills-${thread.threadId}`} className="mb-1.5 flex flex-wrap items-center gap-1.5">
          {thread.nextPills.map((pill) => (
            <button
              key={`${pill.kind}:${pill.label}`}
              type="button"
              disabled={sending}
              data-testid={`area-next-pill-${thread.threadId}`}
              onClick={() => pillClick(pill)}
              className={`inline-flex min-h-6 items-center gap-1 border border-border bg-transparent px-2 py-0.5 text-left text-xs text-foreground hover:bg-state-hover disabled:opacity-40 ${
                pill.kind === "do" ? "rounded-md border-dashed" : "rounded-full"
              }`}
            >
              {pill.emoji ? <span aria-hidden="true">{pill.emoji}</span> : null}
              <span>{pill.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div
        data-testid={`area-composer-${thread.threadId}`}
        data-expanded={expanded ? "true" : "false"}
        className="rounded-lg border border-border bg-card/60 transition-colors focus-within:border-ring"
      >
        {!expanded ? (
          <button
            type="button"
            data-testid={`area-composer-trigger-${thread.threadId}`}
            onClick={() => setExpanded(true)}
            className="flex h-8 w-full items-center gap-2 px-2.5 text-left text-xs text-muted-foreground hover:text-foreground"
          >
            <span className="flex-1 truncate">Reply to {thread.title}…</span>
          </button>
        ) : (
          <div className="p-2">
            <textarea
              ref={inputRef}
              rows={3}
              value={draft}
              disabled={sending}
              data-testid={`area-composer-input-${thread.threadId}`}
              placeholder={`Message ${thread.title}…`}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setExpanded(false);
                } else if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void submit(draft);
                }
              }}
              className="w-full resize-none bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <div className="mt-1.5 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="h-6 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`area-composer-send-${thread.threadId}`}
                disabled={!draft.trim() || sending}
                onClick={() => void submit(draft)}
                className="inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-40"
              >
                <Icon name="ArrowUp" className="size-3" />
                <span>Send</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function FeedBullets({
  items,
  doneBusy,
  onDone,
  onOpen,
}: {
  items: DashboardFeedItem[];
  doneBusy: Record<string, boolean>;
  onDone(item: DashboardFeedItem): void;
  onOpen(href: string, title: string): void;
}) {
  return (
    <ul className="space-y-1.5">
      {items.map((item) => {
        const dot = item.urgency === "urgent" ? "bg-amber-500" : item.urgency === "normal" ? "bg-sky-500" : "bg-muted-foreground/50";
        return (
          <li key={item.id} data-testid={`area-feed-item-${item.id}`} className="flex items-center gap-2 text-[13px]">
            <span className={`size-1.5 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
            <div className="min-w-0 flex-1 truncate">
              <span className="font-medium text-foreground">{item.title}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                data-testid={`area-feed-done-${item.id}`}
                disabled={!!doneBusy[item.id]}
                onClick={() => onDone(item)}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-40"
              >
                <Icon name="Check" className="size-3" />
                <span>Done</span>
              </button>
              {item.openHref ? (
                <button
                  type="button"
                  data-testid={`area-feed-open-${item.id}`}
                  onClick={() => onOpen(item.openHref!, item.title)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                >
                  <span>{item.openLabel ?? "Open"}</span>
                  <Icon name="ArrowUpRight" className="size-3" />
                </button>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function RecentlyFinishedSection({
  areaId,
  items,
  expanded,
  onToggle,
  onOpenThread,
}: {
  areaId: string;
  items: DashboardFinishedItem[];
  expanded: boolean;
  onToggle(): void;
  onOpenThread(threadId: string, title: string, messageSeq: number | null): void;
}) {
  const latestAt = items[0]?.finishedAt ?? 0;
  return (
    <div className="mt-3 pl-2">
      <button
        type="button"
        data-testid={`area-finished-toggle-${areaId}`}
        aria-expanded={expanded}
        onClick={onToggle}
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
      >
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} className="size-3.5" />
        <span>
          Recently finished ({items.length}) · last <span className="font-mono">{formatTimeHM(latestAt)}</span>
        </span>
      </button>
      {expanded ? (
        <ul data-testid={`area-finished-list-${areaId}`} className="mt-1.5 space-y-1 pl-5">
          {items.map((item) => (
            <li key={item.id} className="flex items-center gap-2 text-xs">
              <span className="shrink-0 font-mono text-muted-foreground tabular-nums">{formatTimeHM(item.finishedAt)}</span>
              {item.threadId ? (
                <button
                  type="button"
                  data-testid={`area-finished-item-${item.id}`}
                  onClick={() => onOpenThread(item.threadId!, item.title, item.messageSeq)}
                  className="min-w-0 truncate text-left text-foreground/85 hover:text-primary hover:underline"
                >
                  {item.title}
                </button>
              ) : (
                <span className="min-w-0 truncate text-foreground/85">{item.title}</span>
              )}
              {item.summary ? <span className="truncate text-muted-foreground">{item.summary}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
