// Quiet hours in a source's timezone: inside them, wakes that
// aren't urgent wait until they end (cards go out at once).
import type { SourceConfig } from "./config";

const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** The minute of the day and seconds into it at `now` in `timezone`. */
function localClock(now: number, timezone: string): { minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
  return { minute: part("hour") * 60 + part("minute"), second: part("second") };
}

/** When the quiet hours around `now` end (ms), or null when `now` is outside them. */
export function quietUntil(quiet: SourceConfig["quietHours"], now: number): number | null {
  if (!quiet) return null;
  const start = minutes(quiet.start);
  const end = minutes(quiet.end);
  if (start === end) return null;
  const { minute, second } = localClock(now, quiet.timezone);
  const inside = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  if (!inside) return null;
  const left = (end - minute + 1440) % 1440;
  let at = now + left * 60_000 - second * 1000 - (now % 1000);
  // A clock change (DST) inside the window moves the end by its size: correct by what the local clock reads then.
  for (let step = 0; step < 3; step++) {
    const off = ((end - localClock(at, quiet.timezone).minute + 1440 + 720) % 1440) - 720;
    if (off === 0) break;
    at += off * 60_000;
  }
  return at;
}

/** The local day (YYYY-MM-DD) of `now`, for the digest's key. */
export function localDay(now: number, timezone?: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
