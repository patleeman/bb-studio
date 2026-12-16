import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  APNS_TOKEN_PREFIX,
  deliverApns,
  notificationCategory,
  type ExpoMessage,
  type ExpoTicket,
  type Http2ApnsSender,
} from "./apns.js";
import { forwardToExpo, type ApnsConfigLoader, type DeviceStore, type MobileConstants } from "./apns-config.js";
import { settled } from "./clear.js";
import type { ClearRunner } from "./clear-runner.js";
import { DESK_HOLD_KEY, LAST_DELIVERY_KEY, MUTED_KEY, type LastDelivery } from "./contract.js";
import { DeskHold, holdable, type DeskBeat } from "./desk.js";
import { appendJournal, JOURNAL_KEY, journalEntry, type JournalEntry, type JournalOutcome } from "./journal.js";
import { computeBadgeCount } from "./badge.js";
import { isQuietCompletion } from "./notifications.js";
import { collapseIdFor, PushWindows, summaryBody, windowKey } from "./push-window.js";
import { redactSecrets } from "./redact.js";
import { NeedsYouQuiet } from "./needs-you-quiet.js";
import type { Lookups, RelayFilters, TurnLookup } from "./relay-filters.js";
import { createSerialQueue, redactedErrorMessage } from "./utils.js";

type DeliverOptions = { windowed?: boolean; held?: boolean; later?: "desk" | "window" };
export type DeliveryDeskStatus = { enabled: boolean; atDesk: boolean | null; held: number };

export type DeliveryPipeline = {
  deliver: (messages: ExpoMessage[], options?: DeliverOptions) => Promise<ExpoTicket[]>;
  deliverWithOutcomes: (messages: ExpoMessage[], options?: DeliverOptions) => Promise<{ tickets: ExpoTicket[]; outcomes: JournalOutcome[] }>;
  deskStatus: () => DeliveryDeskStatus;
  beatDesk: (input: DeskBeat) => DeliveryDeskStatus;
  setDeskHoldEnabled: (enabled: boolean) => Promise<DeliveryDeskStatus>;
};

export async function createDeliveryPipeline(deps: {
  bb: BbPluginApi;
  serverId: string;
  constants: MobileConstants;
  apnsConfig: ApnsConfigLoader;
  sender: Http2ApnsSender;
  devices: DeviceStore;
  filters: RelayFilters;
  clearRunner: ClearRunner;
}): Promise<DeliveryPipeline> {
  const { bb, serverId, constants, apnsConfig, sender, devices, filters, clearRunner } = deps;

  // A conversation's reply pushes stay quiet for a few minutes after a needs-you push about it.
  const needsYouQuiet = new NeedsYouQuiet();
  const windows = new PushWindows(async ({ key, messages, shown, held, since }) => {
    const thread = await bb.sdk.threads.get({ threadId: key }).catch(() => null);
    const lastReadAt = thread?.lastReadAt ?? 0;
    if (thread && lastReadAt >= thread.latestAttentionAt) return false;
    const count = thread && lastReadAt >= since ? held : shown;
    const tickets = await deliver(messages.map((message) => ({ ...message, body: summaryBody(message.body, count), collapseId: collapseIdFor(key) })), { windowed: false, later: "window" });
    return tickets.some((ticket) => ticket.status === "ok");
  });
  bb.onDispose(() => windows.dispose());

  let deskHoldEnabled = (await bb.storage.kv.get<{ enabled: boolean }>(DESK_HOLD_KEY))?.enabled !== false;
  const desk = new DeskHold({
    // A held needs-you goes out on release unless its ask is over: the thread read after it was held, or the conversation no longer needs the user.
    stillNeeded: async (message, heldAt) => {
      const data = message.data ?? {};
      const state = typeof data.threadId === "string" ? await clearRunner.readState(data.threadId, []).catch(() => undefined) : undefined;
      if (state === null || (state && (state.lastReadAt ?? 0) > heldAt)) return false;
      const conversationId = typeof data.conversationId === "string" ? data.conversationId : null;
      if (!conversationId) return true;
      return bb.sdk.plugins.callRpc({
        pluginId: "studio", method: "needsYou.open", input: { threadIds: [conversationId] } as never,
        outputSchema: z.object({ open: z.array(z.string()) }), signal: AbortSignal.timeout(5_000),
      }).then((answer) => answer.open.includes(conversationId), () => true);
    },
    seen: async ({ threadId, workerId }) => {
      const state = await clearRunner.readState(threadId, workerId ? [workerId] : []);
      return state === undefined ? undefined : settled(state);
    },
    send: async (messages) => { await deliver(messages, { windowed: false, held: false, later: "desk" }); },
    log: (message) => bb.log.info(message),
  });
  bb.onDispose(() => desk.dispose());

  const deskStatus = (): DeliveryDeskStatus => {
    const { atDesk, held } = desk.status();
    return { enabled: deskHoldEnabled, atDesk, held };
  };

  const enqueueJournal = createSerialQueue();
  function journal(entries: JournalEntry[]): Promise<void> {
    if (entries.length === 0) return Promise.resolve();
    return enqueueJournal(async () => {
      try {
        await bb.storage.kv.set(JOURNAL_KEY, appendJournal((await bb.storage.kv.get<JournalEntry[]>(JOURNAL_KEY)) ?? [], entries));
      } catch (error) {
        bb.log.warn(`delivery journal: ${redactedErrorMessage(error)}`);
      }
    });
  }

  async function deliverWithOutcomes(messages: ExpoMessage[], options: DeliverOptions = {}): Promise<{ tickets: ExpoTicket[]; outcomes: JournalOutcome[] }> {
    const work: ExpoMessage[] = messages.map((message) => ({ ...message, ...(message.data ? { data: { ...message.data } } : {}) }));
    const outcomes: (JournalOutcome | undefined)[] = new Array(work.length);
    const tickets: ExpoTicket[] = new Array(work.length);
    const expoIndexes: number[] = [];
    const apnsIndexes: number[] = [];
    const lookups: Lookups = new Map();
    const owners = new Map<string, Promise<boolean>>();
    const lookup: TurnLookup = { turns: new Map() };
    // Only when a push first comes in: a desk or window release resends it later, and that's not when it went out to speak for the running turn.
    if (options.later === undefined) needsYouQuiet.note(work);
    const studios = await Promise.all(work.map(async (message) => isQuietCompletion(message) || await filters.sentByStudio(message, lookups, owners) || await filters.quietTurn(message, lookup, needsYouQuiet)));
    work.forEach((message, index) => {
      if (studios[index]) {
        tickets[index] = { status: "ok" };
        outcomes[index] = "quiet";
        return;
      }
      (message.to.startsWith(APNS_TOKEN_PREFIX) ? apnsIndexes : expoIndexes).push(index);
    });

    // Muted threads are dropped for the app only; other subscribers still get them.
    const muted = new Set((await bb.storage.kv.get<string[]>(MUTED_KEY)) ?? []);
    if (muted.size > 0) {
      for (let position = apnsIndexes.length - 1; position >= 0; position--) {
        const index = apnsIndexes[position]!;
        const data = work[index]!.data;
        if ([data?.threadId, data?.workerId].some((id) => typeof id === "string" && muted.has(id))) {
          tickets[index] = { status: "ok" };
          outcomes[index] = "muted";
          apnsIndexes.splice(position, 1);
        }
      }
    }

    // While the user is at the desk, pushes about threads wait (desk.ts).
    if (deskHoldEnabled && options.held !== false && apnsIndexes.length > 0) {
      const holding = apnsIndexes.filter((index) => holdable(work[index]!));
      if (desk.hold(holding.map((index) => work[index]!))) {
        for (const index of holding) { tickets[index] = { status: "ok" }; outcomes[index] = "desk"; }
        apnsIndexes.splice(0, apnsIndexes.length, ...apnsIndexes.filter((index) => !holding.includes(index)));
      }
    }

    // One reply push per conversation per window (push-window.ts); the rest wait and go out as one.
    if (options.windowed !== false && apnsIndexes.length > 0) {
      const byKey = new Map<string, number[]>();
      for (const index of apnsIndexes) {
        const key = windowKey(work[index]!);
        if (key) byKey.set(key, [...(byKey.get(key) ?? []), index]);
      }
      const held = new Set<number>();
      for (const [key, indexes] of byKey) {
        if (windows.offer(key, indexes.map((index) => work[index]!))) {
          for (const index of indexes) work[index] = { ...work[index]!, collapseId: collapseIdFor(key) };
        } else {
          for (const index of indexes) { held.add(index); tickets[index] = { status: "ok" }; outcomes[index] = "window"; }
        }
      }
      if (held.size > 0) apnsIndexes.splice(0, apnsIndexes.length, ...apnsIndexes.filter((index) => !held.has(index)));
    }

    if (apnsIndexes.length > 0) {
      const enriched = await filters.enrichInteractions(apnsIndexes.map((index) => work[index]!), lookups);
      apnsIndexes.forEach((index, position) => { work[index] = enriched[position]!; });
      const needsBadge =
        options.later === "desk" ||
        apnsIndexes.some((index) => typeof work[index]!.data?.badge !== "number");
      const badge = needsBadge ? await computeBadgeCount(bb) : undefined;
      for (const index of apnsIndexes) {
        const existingBadge = work[index]!.data?.badge;
        const resolvedBadge =
          options.later === "desk"
            ? (badge ?? existingBadge)
            : (typeof existingBadge === "number" ? existingBadge : badge);
        work[index] = {
          ...work[index]!,
          data: {
            ...work[index]!.data,
            serverId,
            ...(typeof resolvedBadge === "number" ? { badge: resolvedBadge } : {}),
          },
        };
      }
      const apns = await apnsConfig();
      await Promise.all(
        apnsIndexes.map(async (index) => {
          tickets[index] =
            "missing" in apns
              ? { status: "error", message: apns.missing, details: { error: "MobilePluginNotConfigured" } }
              : await deliverApns(work[index]!, apns.config, apns.token, sender.send);
        }),
      );
    }
    if (expoIndexes.length > 0) {
      const expoTickets = await forwardToExpo(constants.expoPushUrl, expoIndexes.map((index) => work[index]!));
      expoIndexes.forEach((index, position) => {
        tickets[index] = expoTickets[position]!;
      });
    }

    // Only attempted deliveries refresh devices; quiet and muted messages do not.
    const deliveryIndexes = [...apnsIndexes, ...expoIndexes];
    await devices.rememberDevices(deliveryIndexes.map((index) => work[index]!), deliveryIndexes.map((index) => tickets[index]!));
    await clearRunner.rememberNotified(apnsIndexes.flatMap((index) => {
      const { threadId, workerId } = work[index]!.data ?? {};
      return tickets[index]?.status === "ok" && typeof threadId === "string"
        ? [{ threadId, ...(typeof workerId === "string" && workerId !== threadId ? { workerId } : {}) }]
        : [];
    }));
    const now = Date.now();
    const resolvedOutcomes: JournalOutcome[] = work.map((_message, index) => outcomes[index] ?? (tickets[index]?.status === "ok" ? "sent" : "error"));
    await journal(work.map((message, index) => {
      const outcome = resolvedOutcomes[index]!;
      const category = outcome === "sent" && message.to.startsWith(APNS_TOKEN_PREFIX) ? notificationCategory(message.data ?? {}) : undefined;
      return journalEntry(message, outcome, now, { ...(category ? { category } : {}), ...(options.later && outcome === "sent" ? { later: options.later } : {}) });
    }));
    // Expo names the device token in some errors; none is stored, logged or printed.
    const errors = tickets.flatMap((ticket) => (ticket.status === "error" ? [redactSecrets(ticket.message ?? "unknown")] : []));
    for (const error of new Set(errors)) bb.log.warn(`push delivery failed: ${error}`);
    await bb.storage.kv.set(LAST_DELIVERY_KEY, {
      at: new Date().toISOString(),
      apns: apnsIndexes.length,
      expo: expoIndexes.length,
      failed: errors.length,
      errors: [...new Set(errors)],
      categories: apnsIndexes.map((index) => notificationCategory(work[index]!.data ?? {}) ?? "none"),
    } satisfies LastDelivery);
    return { tickets, outcomes: resolvedOutcomes };
  }

  async function deliver(messages: ExpoMessage[], options: DeliverOptions = {}): Promise<ExpoTicket[]> {
    return (await deliverWithOutcomes(messages, options)).tickets;
  }

  function beatDesk(input: DeskBeat): DeliveryDeskStatus {
    desk.beat(input);
    return deskStatus();
  }

  const enqueueDeskHold = createSerialQueue();
  function setDeskHoldEnabled(enabled: boolean): Promise<DeliveryDeskStatus> {
    return enqueueDeskHold(async () => {
      deskHoldEnabled = enabled;
      await bb.storage.kv.set(DESK_HOLD_KEY, { enabled });
      if (!enabled) await desk.releaseNow();
      return deskStatus();
    });
  }

  return { deliver, deliverWithOutcomes, deskStatus, beatDesk, setDeskHoldEnabled };
}
