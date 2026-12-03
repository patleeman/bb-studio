// The body of both rules scripts: stdin batch → results on stdout. Reads settings.json and the
// correspondents cache from the source folder; makes no network calls (the 10 s limit).
import { decide, ownDomainsOf } from "./rules.mjs";
import { loadSettings, lower, readStdinJson, stateFile } from "./util.mjs";

export async function runRules() {
  const input = await readStdinJson();
  const settings = loadSettings({ userName: "", commsOwner: "", homeOwner: "", invites: "card", soonCards: true, meetingCards: true, meetingWindowDays: 2, skipCalendars: [], timezone: "UTC", calendarLink: "https://app.fastmail.com/calendar/", soonMinutes: 10, mailCards: false, mailFilter: "", mailFilters: [], primaryRanking: "history+jev", knownDomains: [], dropSenders: [] });
  const cache = stateFile("correspondents.json").read({});
  const known = new Set([...(cache.addresses ?? []), ...(settings.knownAddresses ?? [])].map(lower));
  const ownDomains = ownDomainsOf([...(cache.me ?? []), ...(settings.myAddresses ?? [])]);
  process.stdout.write(JSON.stringify(decide(input, { settings, known, recent: cache.recent ?? [], ownDomains })));
}
