import type { LiveThread } from "../conversations/model";

export const BUSY_LIVE = new Set(["starting", "active", "stopping", "provisioning", "running", "working"]);

export const IDLE_FADE_MS = 12 * 3_600_000;

export function isLiveRunning(t: LiveThread | undefined): boolean {
  if (!t) return false;
  if (t.status && BUSY_LIVE.has(t.status)) return true;
  if (t.runtimeStatus && BUSY_LIVE.has(t.runtimeStatus)) return true;
  return (t.activeBackgroundAgentCount ?? 0) > 0;
}

export function cleanText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
