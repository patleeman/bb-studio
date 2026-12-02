// A meeting in Home's reading pane (12b): when and where, With and Clash
// lines, the afternoon strip with this meeting, your other meetings that
// day and the clash drawn on it, then the prep notes. Your other meetings
// show only here, never as rows.
import { Markdown } from "@get-bb/plugin-sdk/app";
import type { FeedItem } from "../contract";
import { homeDay } from "../home";
import { timeOfDay } from "./home-format";

const HOUR = 3_600_000;

export interface StripMeeting { id: string; title: string; start: number; end: number }

interface MeetingPayload {
  title: string; start: number; end: number; allDay?: boolean; location?: string;
  attendees?: { name: string; address?: string }[];
  conflict?: { title: string; start: number; end: number };
  notes?: string; organizer?: { name: string };
}

/** The strip's hours: the afternoon (noon to 6 PM), widened to hold the meeting and its clash. */
export function stripWindow(meeting: { start: number; end: number }, clash: { start: number; end: number } | null, dayStart: number): { from: number; to: number } {
  const earliest = Math.min(meeting.start, clash?.start ?? meeting.start);
  const latest = Math.max(meeting.end, clash?.end ?? meeting.end);
  const hourOf = (at: number) => (at - dayStart) / HOUR;
  const from = Math.max(0, Math.min(12, Math.floor(hourOf(earliest)) - 1));
  const to = Math.min(24, Math.max(18, Math.ceil(hourOf(latest)) + 1));
  return { from: dayStart + from * HOUR, to: dayStart + to * HOUR };
}

export function MeetingBody({ item, others, timeZone }: { item: FeedItem; others: StripMeeting[]; timeZone: string }) {
  const payload = item.payload as unknown as MeetingPayload;
  // The strip is the meeting's own afternoon, in the user's zone: today's or another day's.
  const dayStart = homeDay(payload.start, timeZone).start;
  const clash = payload.conflict ?? null;
  const when = payload.allDay ? "All day" : `${timeOfDay(payload.start, timeZone)} – ${timeOfDay(payload.end, timeZone)}`;
  const day = new Date(payload.start).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone });
  return (
    <div className="text-[13px]" data-testid="home-meeting">
      <p className="text-foreground/90">{day} · {when}{payload.location ? ` · ${payload.location}` : ""}</p>
      {payload.organizer ? <p className="mt-1 text-muted-foreground">From {payload.organizer.name}</p> : null}
      {payload.attendees?.length ? <p className="mt-1"><span className="text-muted-foreground">With</span> {payload.attendees.map((person) => person.name).join(", ")}</p> : null}
      {clash ? <p className="mt-1 text-destructive" data-testid="feed-conflict"><span className="text-muted-foreground">Clash</span> {clash.title} · {timeOfDay(clash.start, timeZone)} – {timeOfDay(clash.end, timeZone)}</p> : null}
      {payload.allDay ? null : <Strip meeting={{ id: item.id, title: payload.title, start: payload.start, end: payload.end }} clash={clash} others={others} dayStart={dayStart} timeZone={timeZone} />}
      {payload.notes ? (
        <div className="mt-3 rounded-md border border-border bg-muted/40 px-3 py-2.5" data-testid="home-meeting-notes">
          <div className="mb-1 text-[11.5px] text-muted-foreground">Prep notes</div>
          <Markdown content={payload.notes} />
        </div>
      ) : null}
    </div>
  );
}

function Strip({ meeting, clash, others, dayStart, timeZone }: { meeting: StripMeeting; clash: { title: string; start: number; end: number } | null; others: StripMeeting[]; dayStart: number; timeZone: string }) {
  const { from, to } = stripWindow(meeting, clash, dayStart);
  const span = to - from;
  const place = (start: number, end: number) => {
    const left = Math.max(0, (start - from) / span);
    const right = Math.min(1, (end - from) / span);
    return { left: `${left * 100}%`, width: `${Math.max(0.01, right - left) * 100}%` };
  };
  const inside = (each: { start: number; end: number }) => each.end > from && each.start < to;
  const hours: number[] = [];
  for (let at = from; at <= to; at += HOUR) hours.push(at);
  const sameAsClash = (each: StripMeeting) => clash && each.title === clash.title && each.start === clash.start;
  return (
    <div className="mt-3" data-testid="home-strip" aria-label="Your afternoon">
      <div className="relative h-9 rounded-md bg-muted/40">
        {others.filter(inside).filter((each) => each.id !== meeting.id && !sameAsClash(each)).map((each) => (
          <span key={each.id} title={each.title} className="absolute inset-y-1 truncate rounded bg-muted px-1.5 text-[11px] leading-7 text-muted-foreground" style={place(each.start, each.end)}>{each.title}</span>
        ))}
        {clash && inside(clash) ? <span title={clash.title} data-testid="home-strip-clash" className="absolute inset-y-1 truncate rounded border border-destructive/70 bg-destructive/15 px-1.5 text-[11px] leading-[26px] text-destructive" style={place(clash.start, clash.end)}>{clash.title}</span> : null}
        <span title={meeting.title} className="absolute inset-y-1 truncate rounded bg-primary/85 px-1.5 text-[11px] leading-7 font-semibold text-primary-foreground mix-blend-normal" style={place(meeting.start, meeting.end)}>{meeting.title}</span>
      </div>
      <div className="relative mt-1 h-3.5 text-[10.5px] text-muted-foreground">
        {hours.map((at) => <span key={at} className="absolute -translate-x-1/2 first:translate-x-0 last:-translate-x-full" style={{ left: `${((at - from) / span) * 100}%` }}>{new Date(at).toLocaleTimeString("en-US", { hour: "numeric", timeZone }).replace(/\s/, "").toLowerCase()}</span>)}
      </div>
    </div>
  );
}
