import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  APNS_TOKEN_PREFIX,
  DEVICE_TTL_MS,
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
import { createSerialQueue, redactedErrorMessage } from "./utils.js";

function expandHome(path: string): string {
  return path.replace(/^~(?=\/)/, homedir());
}

export type MobileConstants = ReturnType<typeof mobileConstants>;

type MobileSettingsHandle = {
  get(): Promise<{ apnsKey?: { toString(): string } | string; apnsKeyId: string }>;
  experimental_set(values: Record<string, string>): Promise<unknown>;
};
type ApnsConfigResult = { config: ApnsConfig; token: ProviderToken } | { missing: string };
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
      readKeyFile: (path) => readFile(expandHome(path), "utf8"),
    });
    if (report) {
      bb.log.info(describeMobileMigration(report));
      const timer = setTimeout(() => {
        void Promise.resolve()
          .then(() => bb.sdk.plugins.reload({ pluginId: "mobile" }))
          .catch((error: unknown) =>
            bb.log.warn(`Settings moved; reload Studio Mobile to hide the old fields (${redactedErrorMessage(error)}).`),
          );
      }, 3000);
      timer.unref?.();
      bb.onDispose(() => clearTimeout(timer));
    }
  } catch (error) {
    bb.log.warn(`Couldn't migrate Studio Mobile's settings; trying again next load: ${redactedErrorMessage(error)}`);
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
        keyPem = await readFile(expandHome(keyPath), "utf8");
      } catch {
        return { missing: "APNs key is not set, and the legacy key file is not readable" };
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
    const parsed: unknown = await response.json();
    const data = parsed && typeof parsed === "object" && "data" in parsed ? (parsed as { data?: unknown }).data : undefined;
    if (!Array.isArray(data) || data.length !== messages.length) {
      return failed(`Expo returned an unexpected response (${response.status})`);
    }
    return data as ExpoTicket[];
  } catch {
    return failed("Expo push request failed");
  }
}

export type DeviceStore = {
  listActiveApnsDevices: (now?: number) => Promise<string[]>;
  snapshotActiveApnsDevices: (now?: number) => Promise<Record<string, number>>;
  updateDevices: (update: (devices: Record<string, number>) => Record<string, number>) => Promise<void>;
  rememberDevices: (messages: ExpoMessage[], tickets: ExpoTicket[]) => Promise<void>;
};

export function createDeviceStore(bb: BbPluginApi): DeviceStore {
  const enqueueDevices = createSerialQueue();

  async function snapshotActiveApnsDevices(now = Date.now()): Promise<Record<string, number>> {
    const devices = (await bb.storage.kv.get<Record<string, number>>(DEVICES_KEY)) ?? {};
    return Object.fromEntries(
      Object.entries(devices).filter(([to, seen]) => to.startsWith(APNS_TOKEN_PREFIX) && now - seen <= DEVICE_TTL_MS),
    );
  }

  async function listActiveApnsDevices(now = Date.now()): Promise<string[]> {
    return Object.keys(await snapshotActiveApnsDevices(now));
  }

  function updateDevices(update: (devices: Record<string, number>) => Record<string, number>): Promise<void> {
    return enqueueDevices(async () => {
      const devices = (await bb.storage.kv.get<Record<string, number>>(DEVICES_KEY)) ?? {};
      await bb.storage.kv.set(DEVICES_KEY, update(devices));
    });
  }

  async function rememberDevices(messages: ExpoMessage[], tickets: ExpoTicket[]): Promise<void> {
    await updateDevices((devices) => rememberedDevices(devices, messages, tickets, Date.now()));
  }

  return { listActiveApnsDevices, snapshotActiveApnsDevices, updateDevices, rememberDevices };
}
