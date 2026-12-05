// The /btw tab: a workbench tab beside a thread (and on the Studio page)
// that shows one Instant chat. An Instant chat started anywhere else opens in
// the main area like any thread; Home's opens in Home's item pane.

/** The ask tab's id, in a thread's workbench and the Studio page's. */
export const ASK_TAB = "ask";

/** The ask tab's params: the ask's thread. */
export interface AskTabParams { id: string }

export function askTabParams(value: unknown): AskTabParams | null {
  const id = value && typeof value === "object" ? (value as { id?: unknown }).id : null;
  return typeof id === "string" && id ? { id } : null;
}
