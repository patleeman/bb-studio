import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ProviderToken,
  rememberedDevices,
  type ApnsConfig,
  type ExpoMessage,
  type ExpoTicket,
} from "./apns.js";
import { DEVICES_KEY } from "./contract.js";
import {
  describeMobileMigration,
  LEGACY_KEY_PATH_KEY,
  LEGACY_MOBILE_SETTINGS,
  migrateMobileSettings,
  MOBILE_MIGRATED_KEY,
  type mobileConstants,
} from "./settings.js";

export type MobileConstants = ReturnType<typeof mobileConstants>;

export type MobileSettingsHandle = {
  get(): Promise<{ apnsKey?: { toString(): string } | string; apnsKeyId: string }>;
  experimental_set(values: Record<string, string>): Promise<unknown>;
};
export type ApnsConfigResult = { config: ApnsConfig; token: ProviderToken } | { missing: string };
export type ApnsConfigLoader = () => Promise<ApnsConfigResult>;

export async function migrateSettingsIfNeeded(bb: BbPluginApi, settings: MobileSettingsHandle): Promise<void> {
  if (await bb.storage.kv.get(MOBILE_MIGRATED_KEY)) return;
  // The old fields, declared for this load only, so BB returns their values.
  const legacy = bb.settings.define(LEGACY_MOBILE_SETTINGS);
  try {
    const report = await migrateMobileSettings({
      kv: bb.storage.kv,
      keys: { get: () => settings.get(), experimental_set: (values) => settings.experimental_set(values) },
      legacy: { get: () => legacy.get() },
      readKeyFile: (path) => readFile(path.replace(/^~(?=\/)/, homedir()), "utf8"),
    });
    if (report) {
      bb.log.info(describeMobileMigration(report));
      const timer = setTimeout(() => {
        void Promise.resolve()
          .then(() => bb.sdk.plugins.reload({ pluginId: "mobile" }))
          .catch((error: unknown) =>
            bb.log.warn(`Settings moved; reload Studio Mobile to hide the old fields (${error instanceof Error ? error.message : String(error)}).`),
          );
      }, 3000);
      timer.unref?.();
      bb.onDispose(() => clearTimeout(timer));
    }
  } catch (error) {
    bb.log.warn(`Couldn't migrate Studio Mobile's settings; trying again next load: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Current APNs config, or the reason it is not usable yet. */
export function createApnsConfigLoader(bb: BbPluginApi, settings: MobileSettingsHandle, constants: MobileConstants): ApnsConfigLoader {
  let tokenCache: { fingerprint: string; token: ProviderToken } | null = null;

  return async function apnsConfig(): Promise<ApnsConfigResult> {
    const values = await settings.get();
    let keyPem = values.apnsKey?.toString().trim() ?? "";
    // A key file path the migration couldn't read (settings.ts); pasting the key replaces it.
    const keyPath = keyPem === "" ? (await bb.storage.kv.get<string>(LEGACY_KEY_PATH_KEY)) ?? "" : "";
    if (keyPath !== "") {
      try {
        keyPem = await readFile(keyPath.replace(/^~(?=\/)/, homedir()), "utf8");
      } catch {
        return { missing: `APNs key is not set, and the old key file isn't readable at ${keyPath}` };
      }
    }
    if (keyPem === "") return { missing: "APNs key is not set" };
    if (values.apnsKeyId.trim() === "") return { missing: "APNs key ID is not set" };
    const config: ApnsConfig = {
      keyPem,
      keyId: values.apnsKeyId.trim(),
      teamId: constants.teamId,
      bundleId: constants.bundleId,
      environment: constants.environment,
    };
    const fingerprint = `${config.keyId}:${config.teamId}:${createHash("sha256").update(keyPem).digest("hex")}`;
    if (tokenCache?.fingerprint !== fingerprint) {
      try {
        tokenCache = { fingerprint, token: new ProviderToken(config) };
      } catch {
        return { missing: "APNs key could not be parsed as a P-256 private key" };
      }
    }
    return { config, token: tokenCache.token };
  };
}

export async function forwardToExpo(expoPushUrl: string, messages: ExpoMessage[]): Promise<ExpoTicket[]> {
  const failed = (message: string): ExpoTicket[] => messages.map(() => ({ status: "error", message }));
  try {
    const response = await fetch(expoPushUrl, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(messages),
      signal: AbortSignal.timeout(20_000),
    });
    const parsed = (await response.json()) as { data?: ExpoTicket[] };
    if (!Array.isArray(parsed.data) || parsed.data.length !== messages.length) {
      return failed(`Expo returned an unexpected response (${response.status})`);
    }
    return parsed.data;
  } catch {
    return failed("Expo push request failed");
  }
}

export type DeviceStore = {
  updateDevices: (update: (devices: Record<string, number>) => Record<string, number>) => Promise<void>;
  rememberDevices: (messages: ExpoMessage[], tickets: ExpoTicket[]) => Promise<void>;
};

export function createDeviceStore(bb: BbPluginApi): DeviceStore {
  let devicesQueue: Promise<void> = Promise.resolve();

  function updateDevices(update: (devices: Record<string, number>) => Record<string, number>): Promise<void> {
    const task = devicesQueue.then(async () => {
      const devices = (await bb.storage.kv.get<Record<string, number>>(DEVICES_KEY)) ?? {};
      await bb.storage.kv.set(DEVICES_KEY, update(devices));
    });
    devicesQueue = task.catch(() => {});
    return task;
  }

  async function rememberDevices(messages: ExpoMessage[], tickets: ExpoTicket[]): Promise<void> {
    await updateDevices((devices) => rememberedDevices(devices, messages, tickets, Date.now()));
  }

  return { updateDevices, rememberDevices };
}
