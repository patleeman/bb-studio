import type { PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { PluginSettingsValidationError } from "./plugin-settings.js";
import { redactSettingTree } from "./plugin-settings-view.fork.js";
import { holdsRedactedSecret } from "./redact-secrets.fork.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function containsRedactedSecret(value: unknown): boolean {
  if (holdsRedactedSecret(value)) return true;
  if (Array.isArray(value)) return value.some(containsRedactedSecret);
  if (isPlainObject(value)) {
    return Object.values(value).some(containsRedactedSecret);
  }
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

export function forkKeepRedactedSettings(
  descriptors: PluginSettingDescriptors,
  values: Record<string, unknown>,
  current: Record<string, unknown>,
): Record<string, unknown> {
  const errors: string[] = [];
  const kept = Object.fromEntries(
    Object.entries(values).filter(([key, value]) => {
      const descriptor = Object.hasOwn(descriptors, key)
        ? descriptors[key]
        : undefined;
      const isSecret =
        descriptor?.type === "string" && descriptor.secret === true;
      if (!descriptor || isSecret || !containsRedactedSecret(value)) {
        return true;
      }
      const stored = current[key];
      if (
        stored === undefined ||
        !deepEqual(redactSettingTree(stored), value)
      ) {
        errors.push(
          `${key} holds a redacted secret; enter the whole value to replace it`,
        );
      }
      return false;
    }),
  );
  if (errors.length > 0) {
    throw new PluginSettingsValidationError(errors.join("; "));
  }
  return kept;
}
