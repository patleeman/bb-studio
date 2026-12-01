// Home's address in the Studio app, kept apart from the page so the app's
// router doesn't load the page to match it.
export const FEED_SUBPATH = "home";
export const FEED_PATH = `/plugins/studio/studio/${FEED_SUBPATH}`;

/** `home` (the current Bot) or `home/<botId>`. */
export function feedBotFromPath(path: string): string | undefined {
  const rest = path.slice(FEED_SUBPATH.length + 1);
  return rest ? decodeURIComponent(rest.split("/")[0]!) || undefined : undefined;
}
