import { useCallback, useEffect, useRef, useState } from "react";
import {
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadInfoProps,
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useExperiment,
  useBbNavigate,
  useRealtime,
  useRpc,
  type StandardSchemaV1InferOutput,
} from "@get-bb/plugin-sdk/app";
import { Switch } from "@/components/ui/switch";
import type { rpcContract } from "./server.js";

type Contract = typeof rpcContract;
type ThreadAccess = StandardSchemaV1InferOutput<
  Contract["access.thread"]["output"]
>;
type Entry = ThreadAccess["connections"][number];
type Probe = StandardSchemaV1InferOutput<
  Contract["connections.test"]["output"]
>;

const EXPERIMENT = "mcpGateway";
const MAX_CACHED_THREADS = 200;
const threadAccessCache = new Map<string, ThreadAccess>();

function cacheThreadAccess(threadId: string, value: ThreadAccess): void {
  threadAccessCache.delete(threadId);
  threadAccessCache.set(threadId, value);
  if (threadAccessCache.size > MAX_CACHED_THREADS) {
    const oldest = threadAccessCache.keys().next().value;
    if (oldest !== undefined) threadAccessCache.delete(oldest);
  }
}

export function resetThreadConnectionsCacheForTest(): void {
  threadAccessCache.clear();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusWord(entry: Entry, probe: Probe | undefined): string | null {
  if (entry.credentialsRefused) return "Credentials refused";
  if (entry.needsSignIn) return "Needs sign-in";
  if (probe === undefined || probe.ok) return null;
  if (entry.machineNoToken) return "No token yet";
  return probe.reason === "needs_sign_in" ? "Needs sign-in" : "Can't reach";
}

function signInNote(waiting: readonly Entry[]) {
  if (waiting.length === 0) return null;
  const names = waiting.map((entry) => entry.name);
  const listed =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return (
    <p className="px-2 pt-1 text-xs text-muted-foreground">
      {listed} {names.length === 1 ? "needs" : "need"} a sign-in. Sign in from
      Manage, or when an agent asks.
    </p>
  );
}

type Place = "card" | "info";

interface ThreadConnectionsState {
  connections: readonly Entry[];
  count: number;
  probes: Readonly<Record<string, Probe>>;
  busy: string | null;
  error: string | null;
  flip(entry: Entry, on: boolean): Promise<void>;
}

function useThreadConnections(threadId: string): ThreadConnectionsState | null {
  const rpc = useRpc<Contract>();
  const [access, setAccess] = useState<ThreadAccess | null>(
    () => threadAccessCache.get(threadId) ?? null,
  );
  const [probes, setProbes] = useState<Record<string, Probe>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const probed = useRef(false);

  const probe = useCallback(
    (entries: readonly Entry[]): void => {
      for (const entry of entries) {
        if (!entry.on || entry.command !== null) continue;
        rpc
          .call("connections.test", { connection: entry.id })
          .then((result) =>
            setProbes((known) => ({ ...known, [entry.id]: result })),
          )
          .catch(() => undefined);
      }
    },
    [rpc],
  );

  const load = useCallback((): void => {
    rpc
      .call("access.thread", { threadId })
      .then((next) => {
        cacheThreadAccess(threadId, next);
        setAccess(next);
        if (probed.current) return;
        probed.current = true;
        probe(next.connections);
      })
      .catch(() => setAccess(null));
  }, [probe, rpc, threadId]);

  useEffect(() => {
    const cached = threadAccessCache.get(threadId);
    if (cached !== undefined) {
      setAccess(cached);
      if (!probed.current) {
        probed.current = true;
        probe(cached.connections);
      }
      return;
    }
    load();
  }, [load, probe, threadId]);

  useRealtime("access", () => {
    threadAccessCache.clear();
    load();
  });
  useRealtime("sign-in", () => {
    threadAccessCache.clear();
    load();
    if (access !== null) probe(access.connections);
  });

  if (access === null || access.threadId !== threadId) return null;
  const { connections } = access;

  const flip = async (entry: Entry, on: boolean): Promise<void> => {
    setBusy(entry.id);
    setError(null);
    setAccess((known) =>
      known === null
        ? null
        : {
            ...known,
            connections: known.connections.map((candidate) =>
              candidate.id === entry.id
                ? { ...candidate, on, override: on ? "on" : "off" }
                : candidate,
            ),
          },
    );
    try {
      await rpc.call("access.setThread", {
        threadId,
        connection: entry.id,
        override: on ? "on" : "off",
      });
      if (on) probe([{ ...entry, on }]);
    } catch (flipError) {
      setError(errorMessage(flipError));
    } finally {
      threadAccessCache.delete(threadId);
      setBusy(null);
      load();
    }
  };

  return {
    connections,
    count: connections.filter((entry) => entry.on).length,
    probes,
    busy,
    error,
    flip,
  };
}

function ConnectionRow({
  place,
  entry,
  word,
  busy,
  onFlip,
}: {
  place: Place;
  entry: Entry;
  word: string | null;
  busy: boolean;
  onFlip(on: boolean): void;
}) {
  const name = (
    <span className={entry.on ? "text-foreground" : "text-muted-foreground"}>
      {entry.name}
    </span>
  );
  const title = `${entry.name}: ${entry.command ?? entry.url}`;
  const toggle = (
    <Switch
      size="sm"
      aria-label={`${entry.name} in this thread`}
      checked={entry.on}
      disabled={busy}
      onCheckedChange={onFlip}
    />
  );
  if (place === "card") {
    return (
      <ThreadContextCardRow
        leading={<Icon name="Plug02" aria-hidden />}
        label={name}
        title={title}
        trailing={
          <>
            {word === null ? null : <span>{word}</span>}
            {toggle}
          </>
        }
      />
    );
  }
  return (
    <InfoListRow
      leading={
        <span className="flex items-center text-subtle-foreground [&_[data-icon-root]]:size-3">
          <Icon name="Plug02" aria-hidden />
        </span>
      }
      name={name}
      title={title}
      trailing={
        <span className="relative z-10 flex shrink-0 items-center gap-1.5">
          {word === null ? null : (
            <span className="text-2xs text-subtle-foreground">{word}</span>
          )}
          {toggle}
        </span>
      }
    />
  );
}

function ThreadConnections({
  threadId,
  place,
}: {
  threadId: string;
  place: Place;
}) {
  const navigate = useBbNavigate();
  const state = useThreadConnections(threadId);
  if (state === null || state.connections.length === 0) return null;
  const { connections, count, probes, busy, error, flip } = state;
  const waiting = connections.filter(
    (entry) =>
      entry.on && statusWord(entry, probes[entry.id]) === "Needs sign-in",
  );

  return (
    <InfoSection
      label="MCP connections"
      count={count}
      trailing={
        <button
          type="button"
          className="rounded-sm px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => navigate.experimental_toSettings()}
        >
          Manage
        </button>
      }
    >
      <InfoList
        items={connections}
        getKey={(entry) => entry.id}
        limit={5}
        renderItem={(entry) => (
          <ConnectionRow
            place={place}
            entry={entry}
            word={entry.on ? statusWord(entry, probes[entry.id]) : null}
            busy={busy === entry.id}
            onFlip={(on) => void flip(entry, on)}
          />
        )}
      />
      {signInNote(waiting)}
      {error === null ? null : (
        <p className="px-2 pt-1 text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </InfoSection>
  );
}

function ExperimentGate({
  threadId,
  place,
}: {
  threadId: string;
  place: Place;
}) {
  const enabled = experimental_useExperiment(EXPERIMENT);
  if (!enabled) return null;
  return <ThreadConnections key={threadId} threadId={threadId} place={place} />;
}

export function ThreadConnectionsSection({
  threadId,
}: ExperimentalThreadContextCardProps) {
  return <ExperimentGate threadId={threadId} place="card" />;
}

export function ThreadConnectionsInfoSection({
  threadId,
}: ExperimentalThreadInfoProps) {
  return <ExperimentGate threadId={threadId} place="info" />;
}
