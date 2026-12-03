// The calendar side's account: settings, the CalDAV credentials and the user's addresses.
import { CalDav } from "./caldav.mjs";
import { credentialsWhere, loadSettings, lower, readSecrets } from "./util.mjs";

export const CALENDAR_DEFAULTS = {
  userName: "",
  homeOwner: "",
  commsOwner: "",
  timezone: "UTC",
  credentialsFile: "~/.config/staff/fastmail-caldav.env",
  usernameKey: "FASTMAIL_USERNAME",
  passwordKey: "FASTMAIL_CALDAV_APP_PASSWORD",
  caldavUrl: "https://caldav.fastmail.com",
  calendarLink: "https://app.fastmail.com/calendar/",
  myAddresses: [],
  calendars: [],
  soonMinutes: 10,
  invites: "card",
  meetingCards: true,
  meetingWindowDays: 2,
  skipCalendars: [],
};

/**
 * Settings plus a CalDav client, or {error} naming what's missing (never the values).
 */
export function openCalendar(overrides = {}) {
  const settings = { ...loadSettings(CALENDAR_DEFAULTS), ...overrides };
  let secrets;
  try {
    secrets = readSecrets(settings, [settings.usernameKey, settings.passwordKey]);
  } catch (err) {
    return { settings, error: err.message };
  }
  const username = secrets[settings.usernameKey];
  const password = secrets[settings.passwordKey];
  if (!username || !password) {
    const missing = [!username && settings.usernameKey, !password && settings.passwordKey].filter(Boolean).join(" and ");
    return { settings, error: `No ${missing} in ${credentialsWhere(settings)}: save the Fastmail username and an app password with CalDAV access there.` };
  }
  let dav;
  try {
    dav = new CalDav({ base: settings.caldavUrl, username, password });
  } catch (err) {
    return { settings, error: err.message };
  }
  const me = new Set([username, ...settings.myAddresses].map(lower).filter(Boolean));
  return { settings, dav, me };
}

/** The calendars to watch: all event calendars, or those named (or hrefs) in settings.calendars. */
export async function watchedCalendars(dav, settings) {
  const all = await dav.calendars();
  const pick = settings.calendars ?? [];
  return pick.length ? all.filter((c) => pick.includes(c.name) || pick.includes(c.href)) : all;
}
