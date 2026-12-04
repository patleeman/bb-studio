// Whether a thread BB just created is an ask whose row isn't written yet
// (src/ask/service.ts spawns, then records): hidden, made by Studio, not a
// fork, with no parent. Only consulted while an ask's spawn is under way, so
// Studio's other hidden spawns (Decisions' classifier) aren't taken for one.
export function askSpawn(thread: { visibility?: string | null; originPluginId?: string | null; originKind?: string | null; parentThreadId?: string | null; lifecycleOwnerThreadId?: string | null }): boolean {
  return thread.visibility === "hidden" && thread.originPluginId === "studio" && thread.originKind !== "fork" && !thread.parentThreadId && !thread.lifecycleOwnerThreadId;
}
