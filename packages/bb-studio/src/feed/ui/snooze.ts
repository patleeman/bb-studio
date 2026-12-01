// The Snooze menu's choices, worked out on the user's clock: Later today
// (3 hours on, while that is still today), This evening (7 PM; hidden from
// 6 PM), Tomorrow (9 AM), Next week (Monday 9 AM). Pick a time… is the menu's.

export interface SnoozeChoice { id: "later" | "evening" | "tomorrow" | "week"; label: string; until: number }

const at = (base: Date, days: number, hour: number) => {
  const date = new Date(base);
  date.setDate(date.getDate() + days);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
};

export function snoozeChoices(now: number): SnoozeChoice[] {
  const today = new Date(now);
  const choices: SnoozeChoice[] = [];
  const later = new Date(now + 3 * 3_600_000);
  later.setMinutes(later.getMinutes() > 0 ? 60 : 0, 0, 0);
  if (later.getDate() === today.getDate() && later.getHours() < 23) choices.push({ id: "later", label: "Later today", until: later.getTime() });
  if (today.getHours() < 18) choices.push({ id: "evening", label: "This evening", until: at(today, 0, 19) });
  choices.push({ id: "tomorrow", label: "Tomorrow", until: at(today, 1, 9) });
  const toMonday = ((8 - today.getDay()) % 7) || 7;
  choices.push({ id: "week", label: "Next week", until: at(today, toMonday, 9) });
  return choices;
}

/** "9:00 PM", "Tomorrow 9:00 AM", "Mon 9:00 AM": when a snoozed item comes back. */
export function backAt(until: number, now: number): string {
  const time = new Date(until).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = new Date(until), today = new Date(now);
  const days = Math.round((at(day, 0, 0) - at(today, 0, 0)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return `tomorrow ${time}`;
  if (days < 7) return `${day.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  return `${day.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}
