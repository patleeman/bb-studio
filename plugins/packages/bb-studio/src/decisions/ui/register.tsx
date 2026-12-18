import type { Fallback } from "../contract";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useStudioSettings } from "../../settings/ui/use-settings";
import { Button } from "../../kit/ui/index";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../kit/ui/index";
import type { rpcContract } from "../contract";

import { errorMessage as errorText } from "../../kit/format";
import { toReasoningLevelOrNull } from "../../kit/reasoning";

/** Matches the host-rendered settings rows above: copy on the left, control on the right. */
function Row({ label, description, children }: { label: string; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 py-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 sm:max-w-[60%]">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {description ? <div className="mt-0.5 text-xs text-muted-foreground">{description}</div> : null}
      </div>
      <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">{children}</div>
    </div>
  );
}

const FOCUS_REFRESH_FRESH_MS = 15_000;

function decisionsSettingsKey(values: Record<string, unknown> | null): string {
  if (!values) return "";
  return JSON.stringify(
    Object.entries(values)
      .filter(([key]) => key.startsWith("decisions_"))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** Which Jev providers Studio will call, in order, and a connection test. Part of Studio's Jev settings section. */
export function JevConnection({ bare = false }: { bare?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const { values } = useStudioSettings();
  const [status, setStatus] = useState<{ provider: string; routes: { name: string; model: string }[]; problems: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [check, setCheck] = useState<{ state: "idle" | "running" } | { state: "done"; text: string; ok: boolean }>({
    state: "idle",
  });
  const lastFetchedAtRef = useRef(0);

  // Secret keys are not in `values`, so also refresh after a check and on focus.
  const refresh = useCallback(() => {
    lastFetchedAtRef.current = Date.now();
    setLoading(true);
    setError(null);
    void rpc.call("decisions.jev.status", null).then(setStatus, (cause) => setError(errorText(cause))).finally(() => setLoading(false));
  }, [rpc]);
  const decisionsKey = decisionsSettingsKey(values as Record<string, unknown> | null);
  useEffect(refresh, [refresh, decisionsKey]);
  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - lastFetchedAtRef.current < FOCUS_REFRESH_FRESH_MS) return;
      refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const test = async () => {
    setCheck({ state: "running" });
    try {
      const result = await rpc.call("decisions.jev.check", null);
      setCheck(
        result.ok
          ? { state: "done", ok: true, text: `The decision model answered through ${result.via} in ${result.ms} ms.` }
          : { state: "done", ok: false, text: result.error },
      );
    } catch (error) {
      setCheck({ state: "done", ok: false, text: errorText(error) });
    }
    refresh();
  };

  const routes = status?.routes ?? [];
  return (
    <div className={bare ? "divide-y divide-border px-4" : "divide-y divide-border rounded-lg border border-border bg-card px-4"}>
      <Row label={status?.provider === "auto" || !status ? "Providers auto will try" : "In use"}>
        {error ? (
          <><p role="alert" className="text-xs text-destructive">{error}</p><Button size="sm" variant="outline" onClick={refresh}>Retry</Button></>
        ) : loading ? <span className="text-sm text-muted-foreground">Loading…</span> : routes.length ? (
          <ol className="flex flex-col items-start gap-1 text-sm sm:items-end" aria-label="Providers in order">
            {routes.map((route, index) => (
              <li key={route.name} className="text-foreground">
                <span className="text-muted-foreground">{index + 1}.</span> {route.name}{" "}
                <span className="text-muted-foreground">· {route.model}</span>
              </li>
            ))}
          </ol>
        ) : (
          <span className="text-sm text-muted-foreground">None configured</span>
        )}
        {status?.problems.map((problem) => (
          <p key={problem} className="text-xs text-destructive">
            {problem}
          </p>
        ))}
      </Row>
      <Row label="Test connection">
        <Button size="sm" variant="outline" disabled={!routes.length || check.state === "running"} onClick={test}>
          {check.state === "running" ? "Testing…" : "Test"}
        </Button>
        {check.state === "done" && (
          <p role="status" className={check.ok ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>
            {check.text}
          </p>
        )}
      </Row>
    </div>
  );
}

const modeLabels = {
  thread: "The thread's provider",
  model: "A specific model",
  off: "Off",
} as const;

/** The model that decides when no Jev provider answers. Part of Studio's Jev settings section. */
export function FallbackModel({ bare = false }: { bare?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const [value, setValue] = useState<Fallback | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [suggestionFailed, setSuggestionFailed] = useState(false);
  const refresh = useCallback(() => {
    setError(null);
    void rpc.call("decisions.fallback.get", null).then(setValue, (cause) => setError(errorText(cause)));
  }, [rpc]);
  useEffect(refresh, [refresh]);

  const run = async (action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setSuggestionFailed(false);
    try { await action(); } finally { pending.current = false; setBusy(false); }
  };

  const persist = async (next: Fallback) => {
    const previous = value;
    setValue(next);
    setError(null);
    try {
      setValue(await rpc.call("decisions.fallback.set", next));
    } catch (cause) {
      setValue(previous);
      setError(errorText(cause));
    }
  };

  const save = (next: Fallback) => run(() => persist(next));
  const chooseMode = (mode: Fallback["mode"]) => run(async () => {
    if (mode !== "model") return persist({ mode });
    // Start from a real catalog entry so the picker never shows an empty model.
    try {
      const suggestion = await rpc.call("decisions.fallback.suggest", null);
      if (!suggestion) return setError("No available provider has a model to choose.");
      await persist(suggestion);
    } catch (cause) {
      setError(errorText(cause));
      setSuggestionFailed(true);
    }
  });

  if (!value) return <div><p className="text-sm text-muted-foreground">{error ?? "Loading…"}</p>{error && <Button size="sm" variant="outline" onClick={refresh}>Retry</Button>}</div>;
  return (
    <div className={bare ? "divide-y divide-border px-4" : "divide-y divide-border rounded-lg border border-border bg-card px-4"}>
      <Row
        label="If the decision model doesn’t answer, use"
        description="Smart Queue doesn’t use it."
      >
        <Select disabled={busy} value={value.mode} onValueChange={(mode) => void chooseMode(mode as Fallback["mode"])}>
          <SelectTrigger className="w-56" aria-label="Fallback model source">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(modeLabels) as Fallback["mode"][]).map((mode) => (
              <SelectItem key={mode} value={mode}>
                {modeLabels[mode]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>
      {value.mode === "thread" && (
        <Row label="Model" description="Default model, lowest reasoning level.">
          <span className="text-sm text-muted-foreground">Matches each thread</span>
        </Row>
      )}
      {value.mode === "model" && (
        <Row label="Model">
          <ProviderModelPicker
            disabled={busy}
            align="end"
            value={{
              providerId: value.providerId,
              model: value.model,
              reasoningLevel: value.reasoningLevel ?? "low",
              serviceTier: value.serviceTier,
            }}
            onChange={(next) =>
              void save({
                mode: "model",
                providerId: next.providerId,
                model: next.model,
                reasoningLevel: toReasoningLevelOrNull(next.reasoningLevel),
                ...(next.serviceTier ? { serviceTier: next.serviceTier } : {}),
              })
            }
          />
        </Row>
      )}
      {error && <p role="alert" className="py-2 text-xs text-destructive">{error}</p>}
      {suggestionFailed && <Button size="sm" variant="outline" disabled={busy} onClick={() => void chooseMode("model")}>Retry</Button>}
    </div>
  );
}
