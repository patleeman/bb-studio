import { redactSecrets } from "./redact-secrets.fork.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function redactSettingTree(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactSettingTree);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactSettingTree(v)]),
    );
  }
  return value;
}

export function forkRedactSettingValue(
  _descriptor: { type: string },
  value: unknown,
): unknown {
  return redactSettingTree(value);
}

export function forkRedactSettingDescriptor<
  T extends { type: string; default?: unknown },
>(descriptor: T): T {
  if (descriptor.default === undefined) return descriptor;
  return { ...descriptor, default: redactSettingTree(descriptor.default) };
}
