// Settings › Model Router: per-role candidate ordering, enable/disable toggles,
// live headroom/health/cooldown status, and recent routing log.
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../kit/ui/index";
import { Card, Disclosure, SubHeading, Switch } from "../../settings/ui/controls";
import type { CandidateStatusView, RoleStatusView, routerContract, RouterStatusOutput } from "../contract";
import { ROUTER_CHANGED_CHANNEL, type RouterRole } from "../shared";

type RouterRpc = {
  call<M extends keyof typeof routerContract>(method: M, input: unknown): Promise<unknown>;
};

const STATE_LABEL: Record<CandidateStatusView["state"], string> = {
  ready: "Ready",
  high_usage: "High usage",
  disabled: "Disabled",
  not_installed: "Not installed",
  signed_out: "Signed out",
  error: "Error",
  limited: "Exhausted",
  cooldown: "Cooldown",
  unreachable: "Unreachable",
};

const STATE_TONE: Record<CandidateStatusView["state"], string> = {
  ready: "text-emerald-600 dark:text-emerald-400",
  high_usage: "text-warning",
  disabled: "text-muted-foreground",
  not_installed: "text-muted-foreground",
  signed_out: "text-destructive",
  error: "text-destructive",
  limited: "text-destructive",
  cooldown: "text-warning",
  unreachable: "text-destructive",
};

function formatCooldown(until: number | null, now: number): string | null {
  if (!until || until <= now) return null;
  const mins = Math.max(1, Math.ceil((until - now) / 60_000));
  return `Cooldown ${mins}m`;
}

function formatTime(at: number): string {
  try {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return String(at);
  }
}

function CandidateRow({
  role,
  candidate,
  index,
  total,
  now,
  busy,
  onMove,
  onToggle,
}: {
  role: RouterRole;
  candidate: CandidateStatusView;
  index: number;
  total: number;
  now: number;
  busy: boolean;
  onMove: (role: RouterRole, from: number, to: number) => void;
  onToggle: (target: string, enabled: boolean) => void;
}) {
  const cooldownText = formatCooldown(candidate.cooldownUntil, now);
  const statusText = cooldownText ?? STATE_LABEL[candidate.state];
  const usageText = candidate.usagePercent === null ? null : `${candidate.usagePercent}% used`;
  return (
    <div
      data-testid={`router-candidate-${role}-${candidate.key}`}
      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{candidate.label}</span>
          <span className="text-xs text-muted-foreground">{candidate.liveProviderId ?? candidate.providerId}</span>
          <span className={`text-xs font-medium ${STATE_TONE[candidate.state]}`} data-testid="candidate-state">
            {statusText}
          </span>
          {usageText ? (
            <span className="text-xs text-muted-foreground" data-testid="candidate-usage">
              {usageText}
            </span>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy || index === 0}
          aria-label={`Move ${candidate.label} up`}
          data-testid={`router-up-${role}-${index}`}
          onClick={() => onMove(role, index, index - 1)}
        >
          ↑
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy || index === total - 1}
          aria-label={`Move ${candidate.label} down`}
          data-testid={`router-down-${role}-${index}`}
          onClick={() => onMove(role, index, index + 1)}
        >
          ↓
        </Button>
        <Switch
          label={`Enable ${candidate.label}`}
          checked={candidate.enabled}
          disabled={busy || !candidate.providerEnabled}
          onChange={(enabled) => onToggle(candidate.key, enabled)}
        />
      </div>
    </div>
  );
}

function RoleBlock({
  roleView,
  now,
  busy,
  onMove,
  onReset,
  onToggle,
}: {
  roleView: RoleStatusView;
  now: number;
  busy: boolean;
  onMove: (role: RouterRole, from: number, to: number) => void;
  onReset: (role: RouterRole) => void;
  onToggle: (target: string, enabled: boolean) => void;
}) {
  return (
    <div data-testid={`router-role-${roleView.role}`}>
      <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-1">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{roleView.label}</span>
          <span className="text-[11px] text-muted-foreground">{roleView.role}</span>
        </div>
        {roleView.customized ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid={`router-reset-${roleView.role}`}
            onClick={() => onReset(roleView.role)}
          >
            Reset
          </Button>
        ) : null}
      </div>
      <div className="divide-y divide-border/40">
        {roleView.candidates.map((candidate, index) => (
          <CandidateRow
            key={candidate.key}
            role={roleView.role}
            candidate={candidate}
            index={index}
            total={roleView.candidates.length}
            now={now}
            busy={busy}
            onMove={onMove}
            onToggle={onToggle}
          />
        ))}
      </div>
    </div>
  );
}

export function ModelRouterSection() {
  const rpc = useRpc<typeof routerContract>() as unknown as RouterRpc;
  const [status, setStatus] = useState<RouterStatusOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (refresh = false) => {
      try {
        const next = (await rpc.call("router.status", { refresh })) as RouterStatusOutput;
        setStatus(next);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [rpc],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useRealtime(ROUTER_CHANGED_CHANNEL, () => {
    void load(false);
  });

  const move = async (role: RouterRole, from: number, to: number) => {
    if (!status) return;
    const roleView = status.roles.find((r) => r.role === role);
    if (!roleView || to < 0 || to >= roleView.candidates.length) return;
    const keys = roleView.candidates.map((c) => c.key);
    const [moved] = keys.splice(from, 1);
    keys.splice(to, 0, moved!);
    setBusy(true);
    try {
      await rpc.call("router.setRoleOrder", { role, candidates: keys });
      await load(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const resetRole = async (role: RouterRole) => {
    setBusy(true);
    try {
      await rpc.call("router.setRoleOrder", { role, candidates: [] });
      await load(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (target: string, enabled: boolean) => {
    setBusy(true);
    try {
      await rpc.call("router.setProviderEnabled", { target, enabled });
      await load(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!status) {
    return (
      <Card>
        <p role={error ? "alert" : "status"} className={error ? "px-4 py-3 text-sm text-destructive" : "px-4 py-3 text-sm text-muted-foreground"}>
          {error ?? "Loading model router…"}
        </p>
      </Card>
    );
  }

  const providers = [...new Set(status.roles.flatMap((r) => r.candidates.map((c) => c.providerId)))].sort();

  return (
    <div data-testid="studio-settings-model-router" className="space-y-3">
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <Card>
        <div className="flex items-center justify-between gap-2 px-4 py-2.5">
          <span className="text-xs text-muted-foreground">
            {status.roles.length} roles · checked {formatTime(status.checkedAt)}
          </span>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void load(true)}>
            Refresh
          </Button>
        </div>
        <SubHeading>Providers</SubHeading>
        <div className="divide-y divide-border/40">
          {providers.map((providerId) => {
            const enabled = !status.disabledTargets.includes(providerId);
            return (
              <div key={providerId} className="flex items-center justify-between gap-2 px-4 py-2 text-sm">
                <span className="font-medium text-foreground">{providerId}</span>
                <Switch
                  label={`Enable provider ${providerId}`}
                  checked={enabled}
                  disabled={busy}
                  onChange={(next) => void toggle(providerId, next)}
                />
              </div>
            );
          })}
        </div>
        {status.roles.map((roleView) => (
          <RoleBlock
            key={roleView.role}
            roleView={roleView}
            now={status.checkedAt}
            busy={busy}
            onMove={(role, from, to) => void move(role, from, to)}
            onReset={(role) => void resetRole(role)}
            onToggle={(target, enabled) => void toggle(target, enabled)}
          />
        ))}
        <Disclosure label={`Routing log (${status.log.length})`} testId="router-log-disclosure">
          {status.log.length === 0 ? (
            <p className="px-4 py-2.5 text-xs text-muted-foreground">No routing events</p>
          ) : (
            <div className="divide-y divide-border/40" data-testid="router-log-list">
              {status.log.slice(0, 20).map((entry) => {
                const notice = typeof entry.detail?.notice === "string" ? entry.detail.notice : null;
                return (
                  <div key={entry.id} className="space-y-0.5 px-4 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-muted-foreground">{formatTime(entry.createdAt)}</span>
                        <span className="font-medium text-foreground">{entry.role}</span>
                        <span className="text-muted-foreground">{entry.caller}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-foreground">
                          {entry.providerId && entry.model ? `${entry.providerId}/${entry.model}` : "No match"}
                        </span>
                        <span className="text-muted-foreground">{entry.reason}</span>
                      </div>
                    </div>
                    {notice ? <p className="text-muted-foreground">{notice}</p> : null}
                  </div>
                );
              })}
            </div>
          )}
        </Disclosure>
      </Card>
    </div>
  );
}
