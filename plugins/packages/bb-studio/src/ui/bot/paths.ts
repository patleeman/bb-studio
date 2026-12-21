// Route helpers for a Bot's pages under /plugins/studio/studio/bot[/<botId>].
import { BOT_PATH, botPath } from "./selection";

export { BOT_PATH, botPath };

/** The Bot page's path under the Studio panel. */
export const BOT_SUBPATH = "bot";

/** The bare Bot page, where the rail's Bot item goes (not a Bot's page by id, nor New Bot). */
export const isBareBotPath = (pathname: string) => pathname.replace(/\/+$/, "") === BOT_PATH;

/** The Bot's Controls view (bot/<botId>/controls), with `section` scrolled to. */
export const controlsPath = (botId: string, section?: string) => `${botPath(botId)}/controls${section ? `#${section}` : ""}`;

export const isControlsPath = (pathname: string) => /^\/plugins\/studio\/studio\/bot\/[^/]+\/controls\/?$/.test(pathname);
export const isEditBotPath = (pathname: string) => /^\/plugins\/studio\/studio\/bot\/[^/]+\/edit\/?$/.test(pathname);

/** A thread at one message, as BB links it (`/threads/<id>#msg=<seq>`). */
export const messagePath = (threadId: string, seq: number) => `/threads/${encodeURIComponent(threadId)}#msg=${seq}`;
