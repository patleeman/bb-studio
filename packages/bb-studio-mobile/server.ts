// bb-plugin-mobile — server side of BB Studio, the personal native iOS app.
//
// BB's push-notifications plugin only speaks Expo push. BB Studio registers
// `apns:<device token>` subscriptions and points push-notifications'
// `expoPushUrl` at this plugin's /push route, which sends those to APNs and
// forwards every other token to Expo unchanged.
//
// Plugins without BB's shared notification queue send through `notify`, which
// reaches the devices this relay has delivered to before.
//
// Once a notified thread is read or answered anywhere, a silent push tells the
// app to remove its notifications (see src/clear.ts).
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Http2ApnsSender, type ExpoMessage } from "./src/apns.js";
import { createApnsConfigLoader, createDeviceStore, migrateSettingsIfNeeded } from "./src/apns-config.js";
import { createClearRunner } from "./src/clear-runner.js";
import { registerMobileCli } from "./src/cli.js";
import { batchSchema } from "./src/contract.js";
import { createDeliveryPipeline } from "./src/delivery.js";
import { LiveActivityTokens, MOBILE_MIGRATIONS } from "./src/live-activities.js";
import { createRelayFilters } from "./src/relay-filters.js";
import { registerMobileRpc } from "./src/rpc.js";
import { MOBILE_SETTINGS, mobileConstants } from "./src/settings.js";
import { StudioApprovals } from "./src/studio-approvals.js";

export { mobileContract, notifyInput } from "./src/contract.js";

export default async function plugin(bb: BbPluginApi) {
  // Durable identity lets the phone reject pushes from a different selected server.
  const serverId = (await bb.storage.kv.get<string>("server-id")) ?? randomUUID();
  await bb.storage.kv.set("server-id", serverId);
  bb.http.route("GET", "/identity", (context) => context.json({ serverId }));

  // Only the APNs key and Key ID are settings (src/settings.ts); the rest are constants.
  const settings = bb.settings.define(MOBILE_SETTINGS);
  const constants = mobileConstants();
  await migrateSettingsIfNeeded(bb, settings);

  const db = bb.storage.database();
  bb.storage.migrate(db, MOBILE_MIGRATIONS);
  const activityTokens = new LiveActivityTokens(db);

  const sender = new Http2ApnsSender();
  bb.onDispose(() => sender.close());

  const apnsConfig = createApnsConfigLoader(bb, settings, constants);
  const devices = createDeviceStore(bb);
  const studioApprovals = new StudioApprovals();
  const filters = createRelayFilters(bb, studioApprovals);
  const clearRunner = createClearRunner({ bb, serverId, apnsConfig, sender, updateDevices: devices.updateDevices });
  const delivery = await createDeliveryPipeline({ bb, serverId, constants, apnsConfig, sender, devices, filters, clearRunner });

  // Token auth: only the push-notifications sender (given the tokened URL) may post here.
  bb.http.route(
    "POST",
    "/push",
    async (context) => {
      let raw: unknown;
      try {
        raw = await context.req.json();
      } catch {
        return context.json({ errors: [{ code: "VALIDATION_ERROR", message: "Body must be JSON" }] }, 400);
      }
      const parsed = batchSchema.safeParse(raw);
      if (!parsed.success) {
        return context.json({ errors: [{ code: "VALIDATION_ERROR", message: "Expected push messages" }] }, 400);
      }
      return context.json({ data: await delivery.deliver(parsed.data as ExpoMessage[]) });
    },
    { auth: "token" },
  );

  await registerMobileRpc({ bb, apnsConfig, sender, activityTokens, delivery, studioApprovals });
  registerMobileCli({ bb, apnsConfig, activityTokens, deskStatus: delivery.deskStatus });
}
