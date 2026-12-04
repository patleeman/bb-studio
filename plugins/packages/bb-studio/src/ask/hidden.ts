import type { AskSpawn } from "./store";

// Whether a thread BB just created is an ask whose row isn't written yet
// (src/ask/service.ts spawns, then records): hidden, made by Studio, not a
// fork, with no parent, and with the title and provider an ask spawn under
// way asked for. A runner or another of Studio's hidden spawns made at the
// same moment doesn't match.
export function askSpawn(thread: { visibility?: string | null; originPluginId?: string | null; originKind?: string | null; parentThreadId?: string | null; lifecycleOwnerThreadId?: string | null; title?: string | null; providerId?: string | null }, spawns: readonly AskSpawn[]): boolean {
  if (thread.visibility !== "hidden" || thread.originPluginId !== "studio" || thread.originKind === "fork" || thread.parentThreadId || thread.lifecycleOwnerThreadId) return false;
  return spawns.some((spawn) => spawn.title === thread.title && (!thread.providerId || spawn.providerId === thread.providerId));
}
