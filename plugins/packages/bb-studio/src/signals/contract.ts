// The Signals page's RPCs (desktop Studio). Scripts never call these: they
// only print to stdout (docs/signals.md).
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// Studio's frontend imports the contract, and a plugin frontend bundle can't
// resolve the root SDK. The SDK helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

export const SIGNALS_CHANGED_CHANNEL = "signals-changed";
const sourceId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

export const signalsSource = z.object({
  id: z.string(),
  name: z.string(),
  mode: z.enum(["push", "poll"]).nullable(),
  enabled: z.boolean(),
  /** Why the config can't run (source.json, a script path). */
  error: z.string().nullable(),
  status: z.enum(["off", "error", "starting", "running", "waiting", "backoff", "stopped"]),
  connected: z.boolean(),
  note: z.string().nullable(),
  lastEventAt: z.number().nullable(),
  /** Received minus the event's own time, for the last event. */
  lagMs: z.number().nullable(),
  nextRunAt: z.number().nullable(),
  failures: z.number(),
  owner: z.string().nullable(),
  /** Events received today by result (pending: not ruled yet). */
  today: z.record(z.string(), z.number()),
  /** Open alerts: down, silent, limited. */
  alerts: z.array(z.string()),
});
export type SignalsSource = z.infer<typeof signalsSource>;

export const signalsEvent = z.object({
  source: z.string(), id: z.string(), kind: z.string(), summary: z.string(), at: z.number(), receivedAt: z.number(),
  result: z.string().nullable(), priority: z.string().nullable(), status: z.string(), owner: z.string().nullable(), note: z.string().nullable(),
});
export type SignalsEvent = z.infer<typeof signalsEvent>;

export const signalsRpcContract = defineRpcContract({
  /** Every source with its health, and the newest events (all sources, or one) with their results. */
  "signals.overview": {
    input: z.object({ source: sourceId.optional(), limit: z.number().int().min(1).max(500).optional() }),
    output: z.object({ root: z.string(), sources: z.array(signalsSource), events: z.array(signalsEvent) }),
  },
  /** Turns a source on or off (its source.json's `enabled`). */
  "signals.setEnabled": { input: z.object({ id: sourceId, enabled: z.boolean() }), output: z.object({ ok: z.literal(true) }) },
  /** Restarts a source: a stopped push script, or a poll run now. */
  "signals.restart": { input: z.object({ id: sourceId }), output: z.object({ ok: z.literal(true) }) },
  /** Reads the source folders again (a new or edited source). */
  "signals.reload": { input: z.object({}), output: z.object({ ok: z.literal(true) }) },
});
