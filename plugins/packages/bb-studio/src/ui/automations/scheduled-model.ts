import type { ScheduledItem } from "../../scheduled";
import { useStudioSettings } from "../../settings/ui/use-settings";

const DAY = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
const wallFormats = new Map<string, Intl.DateTimeFormat>();

function zoneOption(zone?: string): { timeZone: string } | Record<string, never> {
  return zone ? { timeZone: zone } : {};
}

function dayNumber(at: number, zone?: string): number {
  if (!zone) {
    const date = new Date(at);
    return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY);
  }
  let fmt = wallFormats.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" });
    wallFormats.set(zone, fmt);
  }
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
  return Math.round(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / DAY);
}

function formatter(shape: "time" | "weekday" | "day", zone?: string): Intl.DateTimeFormat {
  const key = `${shape}|${zone ?? ""}`;
  let found = formatters.get(key);
  if (!found) {
    const options: Intl.DateTimeFormatOptions = shape === "time" ? { hour: "numeric", minute: "2-digit" }
      : shape === "weekday" ? { weekday: "short" }
      : { month: "short", day: "numeric" };
    found = new Intl.DateTimeFormat("en-US", { ...options, ...zoneOption(zone) });
    formatters.set(key, found);
  }
  return found;
}

export function shortWhen(at: number, now = Date.now(), zone?: string): string {
  const days = dayNumber(at, zone) - dayNumber(now, zone);
  if (days === 0) return formatter("time", zone).format(at);
  if (Math.abs(days) < 7) return formatter("weekday", zone).format(at);
  return formatter("day", zone).format(at);
}

export const SCHEDULED_ICON: Record<ScheduledItem["kind"], string> = {
  todo: "ListTodo",
  checkin: "Clock",
  reminder: "Bell",
  watcher: "Eye",
  runner: "Repeat",
  schedule: "Calendar",
  bb: "Workflow",
};

export function scheduledMeta(item: Pick<ScheduledItem, "state" | "nextAt" | "scheduleText">, now = Date.now(), zone?: string): string {
  if (item.state === "paused") return "Paused";
  return item.nextAt !== null ? shortWhen(item.nextAt, now, zone) : item.scheduleText;
}

export function useTodosZone(): string | undefined {
  const { timeZone } = useStudioSettings();
  return timeZone ?? undefined;
}
