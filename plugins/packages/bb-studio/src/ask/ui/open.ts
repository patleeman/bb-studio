// Where an ask's answer opens (Ask v1): on Home, in Home's item pane; in a
// thread, a workbench tab beside it that reads the thread; elsewhere a tab
// in the page's side panel, else Home. A kept ask is a thread: it opens as one.
import { FEED_PATH } from "../../feed/ui/route";
import { STUDIO_PLUGIN } from "../../tab-kinds";
import { openStudioTab } from "../../ui/tab-open";
import { markAskOpened, showHomeAsk } from "./state";

/** The ask tab's id, in a thread's workbench and the Studio page's. */
export const ASK_TAB = "ask";

/** The ask tab's params: the ask's thread. */
export interface AskTabParams { id: string }

export function askTabParams(value: unknown): AskTabParams | null {
  const id = value && typeof value === "object" ? (value as { id?: unknown }).id : null;
  return typeof id === "string" && id ? { id } : null;
}

/** Home, `home` or `home/<botId>`, in the Studio app. */
export function isHomePath(pathname: string): boolean {
  return pathname === FEED_PATH || pathname.startsWith(`${FEED_PATH}/`);
}

/** The thread on screen, from `/threads/<id>` (or a project's thread path). */
export function threadOnScreen(pathname: string): string | null {
  const match = /\/threads\/([^/?#]+)/.exec(pathname);
  return match ? decodeURIComponent(match[1]!) : null;
}

export type AskPlace = { kind: "home" } | { kind: "thread"; threadId: string } | { kind: "elsewhere" };

export function askPlace(pathname: string, activeThreadId: string | null | undefined): AskPlace {
  if (isHomePath(pathname)) return { kind: "home" };
  const threadId = threadOnScreen(pathname) ?? activeThreadId ?? null;
  return threadId ? { kind: "thread", threadId } : { kind: "elsewhere" };
}

export interface OpenAskDeps {
  openTab: typeof openStudioTab;
  showHome(id: string): void;
  goHome(): void;
  openThread(threadId: string): void;
}

const defaults = (goHome: () => void, openThread: (threadId: string) => void): OpenAskDeps => ({ openTab: openStudioTab, showHome: showHomeAsk, goHome, openThread });

/** Opens ask `id` where `place` says. */
export async function openAsk(ask: { id: string; title: string; kept: boolean; keptThreadId?: string | null }, place: AskPlace, deps: OpenAskDeps | { goHome(): void; openThread(threadId: string): void }): Promise<void> {
  const use = "openTab" in deps ? deps : defaults(deps.goHome, deps.openThread);
  if (ask.kept) { use.openThread(ask.keptThreadId ?? ask.id); return; }
  markAskOpened(ask.id);
  if (place.kind === "home") { use.showHome(ask.id); return; }
  const open = { pluginId: STUDIO_PLUGIN, tabId: ASK_TAB, params: { id: ask.id }, title: ask.title };
  if (await use.openTab(open, { threadId: place.kind === "thread" ? place.threadId : null }).catch(() => false)) return;
  use.showHome(ask.id);
  use.goHome();
}
