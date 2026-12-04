import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { APNS_TOKEN_PREFIX, DEVICE_TTL_MS, isGoneResult, sendApns, type ExpoTicket, type Http2ApnsSender } from "./apns.js";
import type { ApnsConfigLoader } from "./apns-config.js";
import { DEVICES_KEY, LAST_DELIVERY_KEY, mobileContract, MUTED_KEY, type LastDelivery } from "./contract.js";
import type { DeliveryPipeline } from "./delivery.js";
import type { JournalOutcome } from "./journal.js";
import { liveActivityPayload, liveActivityPriority, type LiveActivityTokens } from "./live-activities.js";
import { setThreadMuted, stillMuted } from "./mute-levels.js";
import { isQuietCompletion } from "./notifications.js";
import { redactSecrets } from "./redact.js";
import type { StudioApprovals } from "./studio-approvals.js";

const MUTE_LEVELS_SYNCED_KEY = "muted-threads:levels-synced";
const MAX_MUTED = 500;

export async function registerMobileRpc(deps: {
  bb: BbPluginApi;
  apnsConfig: ApnsConfigLoader;
  sender: Http2ApnsSender;
  activityTokens: LiveActivityTokens;
  delivery: DeliveryPipeline;
  studioApprovals: StudioApprovals;
}): Promise<void> {
  const { bb, apnsConfig, sender, activityTokens, delivery, studioApprovals } = deps;

  let mutedQueue: Promise<unknown> = Promise.resolve();
  const callRpc = (call: Parameters<typeof bb.sdk.plugins.callRpc>[0]) => bb.sdk.plugins.callRpc(call);
  // Threads muted before the two mutes were one get BB's level once.
  if (!(await bb.storage.kv.get(MUTE_LEVELS_SYNCED_KEY))) {
    const before = (await bb.storage.kv.get<string[]>(MUTED_KEY)) ?? [];
    const results = await Promise.all(before.map((threadId) => setThreadMuted(callRpc, threadId, true)));
    if (results.every(Boolean)) await bb.storage.kv.set(MUTE_LEVELS_SYNCED_KEY, { at: Date.now() });
  }

  bb.rpc.register(mobileContract, {
    async notify(input) {
      if (isQuietCompletion({ body: input.body, data: { kind: input.kind } })) return { ok: true as const, sent: 0 };
      // Devices unseen past the TTL are not sent to; the next delivery prunes them.
      const now = Date.now();
      const devices = Object.entries((await bb.storage.kv.get<Record<string, number>>(DEVICES_KEY)) ?? {})
        .flatMap(([to, seen]) => (now - seen > DEVICE_TTL_MS ? [] : [to]));
      // Without a thread there is nothing to reply to, so leave out the kind that adds a reply box.
      const bot = { ...(input.botId ? { botId: input.botId } : {}), ...(input.conversationId ? { conversationId: input.conversationId } : {}), ...(input.workerId ? { workerId: input.workerId } : {}), ...(input.interactionId ? { interactionId: input.interactionId } : {}), ...(input.quietsReply ? { quietsReply: true } : {}), ...(input.badge !== undefined ? { badge: input.badge } : {}), ...(input.kind === "needs-you" && input.askRef ? { askRef: input.askRef } : {}) };
      const data = input.threadId
        ? { kind: input.kind, threadId: input.threadId, projectId: input.projectId, ...(input.path ? { path: input.path } : {}), ...bot }
        : { projectId: input.projectId, ...(input.path ? { path: input.path } : {}), ...bot };
      const approval = input.kind === "pending-interaction" && input.workerId && input.interactionId ? input.interactionId : null;
      let tickets: ExpoTicket[] = [];
      let outcomes: JournalOutcome[] = [];
      try {
        if (devices.length > 0) {
          ({ tickets, outcomes } = await delivery.deliverWithOutcomes(devices.map((to) => ({
            to, title: input.title, body: input.body, sound: "default", data: { ...data, ...(input.category ? { category: input.category, loopId: input.loopId, actions: input.actions, ...(input.loopKind ? { loopKind: input.loopKind } : {}), ...(input.options?.length ? { options: input.options } : {}) } : {}) },
            ...(input.coalesceKey ? { collapseId: input.coalesceKey } : {}),
          }))));
        }
      } finally {
        if (approval) studioApprovals.finish(approval, devices.filter((_to, index) => tickets[index]?.status === "ok"));
      }
      const sent = outcomes.filter((outcome) => outcome === "sent").length;
      return { ok: true as const, sent };
    },
    async push_status() {
      const apns = await apnsConfig();
      const now = Date.now();
      const devices = Object.entries((await bb.storage.kv.get<Record<string, number>>(DEVICES_KEY)) ?? {})
        .filter(([to, seen]) => to.startsWith(APNS_TOKEN_PREFIX) && now - seen <= DEVICE_TTL_MS).length;
      const last = await bb.storage.kv.get<LastDelivery>(LAST_DELIVERY_KEY);
      return {
        ready: !("missing" in apns),
        problem: "missing" in apns ? apns.missing : null,
        devices,
        lastDelivery: last ? { at: Date.parse(last.at) || 0, sent: Math.max(0, last.apns + last.expo - (last.failed ?? last.errors.length)) } : null,
        deskHold: delivery.deskStatus(),
      };
    },
    desk_beat(input) {
      return delivery.beatDesk(input);
    },
    desk_hold_set({ enabled }) {
      return delivery.setDeskHoldEnabled(enabled);
    },
    async push_test() {
      const apns = await apnsConfig();
      if ("missing" in apns) return { ok: false, sent: 0, message: apns.missing };
      const now = Date.now();
      const devices = Object.entries((await bb.storage.kv.get<Record<string, number>>(DEVICES_KEY)) ?? {})
        .flatMap(([to, seen]) => (to.startsWith(APNS_TOKEN_PREFIX) && now - seen <= DEVICE_TTL_MS ? [to] : []));
      if (!devices.length) return { ok: false, sent: 0, message: "No phone has received a push yet. Open the BB Studio app and allow notifications." };
      const tickets = await delivery.deliver(devices.map((to) => ({ to, title: "BB Studio", body: "Test push from Studio Mobile. Pushes work.", sound: "default", data: {} })));
      const sent = tickets.filter((ticket) => ticket.status === "ok").length;
      const failed = tickets.flatMap((ticket) => (ticket.status === "error" ? [redactSecrets(ticket.message ?? "unknown")] : []));
      return sent
        ? { ok: true, sent, message: `Sent to ${sent} phone${sent === 1 ? "" : "s"}.` }
        : { ok: false, sent: 0, message: `Apple didn't take it: ${[...new Set(failed)].join("; ") || "unknown error"}` };
    },
    async mute_list() {
      const own = (await bb.storage.kv.get<string[]>(MUTED_KEY)) ?? [];
      // BB's level is the mute; a thread unmuted on the desktop leaves the phone's list too.
      const kept = await stillMuted(callRpc, own);
      if (kept === null || kept.length === own.length) return { threadIds: own };
      const next = mutedQueue.then(async () => {
        const current = (await bb.storage.kv.get<string[]>(MUTED_KEY)) ?? [];
        const threadIds = current.filter((id) => kept.includes(id) || !own.includes(id));
        await bb.storage.kv.set(MUTED_KEY, threadIds);
        return { threadIds };
      });
      mutedQueue = next.catch(() => {});
      return next;
    },
    mute_set(input) {
      // Serialized so quick toggles from several devices never overwrite each other.
      const next = mutedQueue.then(async () => {
        const current = (await bb.storage.kv.get<string[]>(MUTED_KEY)) ?? [];
        const rest = current.filter((id) => id !== input.threadId);
        const threadIds = input.muted ? [...rest, input.threadId].slice(-MAX_MUTED) : rest;
        await bb.storage.kv.set(MUTED_KEY, threadIds);
        // The same mute everywhere: BB's own level for the thread. Best effort; the list above still mutes the phone.
        await setThreadMuted(callRpc, input.threadId, input.muted);
        return { threadIds };
      });
      mutedQueue = next.catch(() => {});
      return next;
    },
    live_activity_register(input) {
      activityTokens.register(input);
      return { ok: true as const };
    },
    live_activity_unregister(input) {
      return { removed: activityTokens.unregister(input) };
    },
    async live_activity_push(input) {
      const tokens = activityTokens.forBot(input.botId, input.event === "start" ? "push-to-start" : "update");
      if (!tokens.length) return { sent: 0, removed: 0 };
      const apns = await apnsConfig();
      if ("missing" in apns) throw new Error(apns.missing);
      const payload = liveActivityPayload(input, Date.now());
      const priority = liveActivityPriority(input);
      let sent = 0;
      let removed = 0;
      const pushed = new Set<string>();
      for (const token of tokens) {
        if (pushed.has(token.token)) continue;
        pushed.add(token.token);
        const result = await sendApns({ deviceToken: token.token, payload, pushType: "liveactivity", priority }, apns.config, apns.token, sender.send);
        if (isGoneResult(result)) {
          for (const each of tokens) if (each.token === token.token) activityTokens.forget(each);
          removed++;
          continue;
        }
        if (result.status !== 200) {
          bb.log.warn(`Live Activity ${input.event} push failed: ${redactSecrets(String(result.reason ?? result.status))}`);
          continue;
        }
        sent++;
        if (input.event === "end") for (const each of tokens) if (each.token === token.token) activityTokens.forget(each);
      }
      return { sent, removed };
    },
  });
}
