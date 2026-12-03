// The body of each native kind. Studio's frame (FeedCard) draws the source
// line and the actions; a renderer draws the middle and edits in place.
// Edits are a flat map of field paths ("draft.body", "choice") that travel
// with the primary action.
import { Component, useState, type ReactNode } from "react";
import { Markdown } from "@get-bb/plugin-sdk/app";
import type { FeedBriefAccent, FeedItem, FeedKind } from "../contract";
import { parseInline, type BriefInline } from "../brief";
import type { feedPayloadSchemas } from "../contract";
import type { z } from "zod";
import { CustomCard } from "./CustomCard";
import { FeedHtml } from "./FeedHtml";
import { changedSpan } from "./home-format";

type Payload<K extends FeedKind> = z.output<(typeof feedPayloadSchemas)[K]>;
export type Edits = Record<string, unknown>;

export interface RendererProps<K extends FeedKind = FeedKind> {
  item: FeedItem & { kind: K };
  payload: Payload<K>;
  edits: Edits;
  setEdit(path: string, value: unknown): void;
  /** Sends a secondary action (a digest entry's Undo). */
  act(actionId: string, edits: Edits): void;
  /** Opens a deeper view as a Workbench tab (a mini app card's Open). */
  open(href: string, title: string): void;
  busy: boolean;
  /** Fields an agent just changed, by path, with the text before: the change shows marked until the user keeps or undoes it. */
  highlight?: Record<string, string> | undefined;
}

const MUTED = "text-muted-foreground";
const SUNK = "rounded-md border border-border bg-muted/40";

const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const range = (start: number, end: number, allDay?: boolean) => allDay ? day(start) : `${day(start)} · ${time(start)} – ${time(end)}`;
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]!.toUpperCase()).join("");
export const editValue = <T,>(edits: Edits, path: string, fallback: T): T => (path in edits ? edits[path] as T : fallback);

function Person({ name, detail, at }: { name: string; detail?: string | undefined; at?: number | undefined }) {
  return (
    <div className="flex items-center gap-3">
      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-primary/20 text-xs font-semibold text-foreground">{initials(name)}</span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-semibold">{name}</div>
        {detail ? <div className={`truncate text-xs ${MUTED}`}>{detail}</div> : null}
      </div>
      {at ? <time className={`self-start text-xs ${MUTED}`}>{time(at)}</time> : null}
    </div>
  );
}

/**
 * A prepared draft: read as text, click to edit in place. It stays an editor
 * once opened, sized to its text, so leaving it never moves the actions row
 * under the pointer (a click on Send would land on nothing).
 */
export function DraftBox({ label, value, onChange, disabled, before }: { label: string; value: string; onChange(value: string): void; disabled: boolean; before?: string | undefined }) {
  const [editing, setEditing] = useState(false);
  const change = before != null && before !== value ? changedSpan(before, value) : null;
  return (
    <div className={`mt-3 px-3 py-2.5 ${SUNK}`} data-testid="feed-draft">
      <div className={`mb-1.5 text-[11.5px] ${MUTED}`}>{label}</div>
      {editing ? (
        <textarea aria-label={label} autoFocus disabled={disabled} value={value} onChange={(event) => onChange(event.target.value)}
          rows={Math.max(2, value.split("\n").length + Math.floor(value.length / 90))}
          className="block w-full resize-y bg-transparent text-[13.5px] leading-relaxed outline-none" />
      ) : (
        <button type="button" disabled={disabled} onClick={() => setEditing(true)} className="block w-full whitespace-pre-wrap text-left text-[13.5px] leading-relaxed text-foreground/90 focus-visible:outline-none">
          {change ? <>{change.head}<mark data-testid="feed-draft-edit" className="rounded-[3px] bg-success/15 px-0.5 text-foreground shadow-[inset_0_-1px_0] shadow-success/50">{change.changed}</mark>{change.tail}</> : value || <span className={MUTED}>Write a reply</span>}
        </button>
      )}
    </div>
  );
}

function Conflict({ title, start, end }: { title: string; start: number; end: number }) {
  return <p className="mt-2 text-[13px] text-destructive" data-testid="feed-conflict">Overlaps {title} · {time(start)} – {time(end)}</p>;
}

function DateBlock({ at }: { at: number }) {
  const date = new Date(at);
  return (
    <div aria-hidden className={`w-12 shrink-0 py-1 text-center ${SUNK}`}>
      <div className="text-[10px] font-semibold uppercase text-destructive">{date.toLocaleDateString(undefined, { month: "short" })}</div>
      <div className="text-lg font-medium leading-tight">{date.getDate()}</div>
    </div>
  );
}

function Email({ item, payload, edits, setEdit, busy, highlight }: RendererProps<"email">) {
  const earlier = (payload.threadSize ?? 1) - 1;
  const sender = payload.from.address?.toLowerCase();
  const elsewhere = (payload.replyTo ?? []).filter((person) => person.address && person.address.toLowerCase() !== sender);
  return <>
    <Person name={payload.from.name} detail={payload.from.address} at={payload.received} />
    {elsewhere.length ? <div className="mt-1 text-xs font-medium text-warning" data-testid="feed-reply-to">Reply goes to {elsewhere.map((person) => person.address).join(", ")}</div> : null}
    {/* The subject, unless the frame's title already says it. */}
    {payload.subject !== item.title ? <div className="mt-3 text-base font-semibold">{payload.subject}</div> : null}
    {earlier > 0 ? <div className={`mt-1 text-xs ${MUTED}`}>{earlier} earlier {earlier === 1 ? "message" : "messages"}</div> : null}
    <p className="mt-1.5 line-clamp-6 whitespace-pre-wrap text-[13px] leading-relaxed text-foreground/80">{payload.body}</p>
    {payload.draft ? <DraftBox label="Your reply" value={editValue(edits, "draft.body", payload.draft.body)} onChange={(value) => setEdit("draft.body", value)} disabled={busy} before={highlight?.["draft.body"]} /> : null}
  </>;
}

function EventBody({ payload, organizer }: { payload: Payload<"event">; organizer?: string }) {
  return <>
    <div className="flex gap-3">
      <DateBlock at={payload.start} />
      <div className="min-w-0">
        <div className="font-semibold">{payload.title}</div>
        <div className={`text-[13px] ${MUTED}`}>{range(payload.start, payload.end, payload.allDay)}{payload.location ? ` · ${payload.location}` : ""}</div>
        {organizer ? <div className={`text-xs ${MUTED}`}>From {organizer}</div> : null}
      </div>
    </div>
    {payload.conflict ? <Conflict {...payload.conflict} /> : null}
    {payload.attendees?.length ? <p className={`mt-2 text-xs ${MUTED}`}>{payload.attendees.map((person) => person.name).join(", ")}</p> : null}
    {payload.notes ? <div className={`mt-3 px-3 py-2.5 text-[13px] ${SUNK}`}><Markdown content={payload.notes} /></div> : null}
  </>;
}

function Task({ payload, edits, setEdit, busy }: RendererProps<"task">) {
  return <>
    <div className="font-semibold">{payload.text}</div>
    {payload.due ? <div className={`text-[13px] ${MUTED}`}>Due {day(payload.due)} · {time(payload.due)}</div> : null}
    {payload.notes ? <p className="mt-2 whitespace-pre-wrap text-[13px] text-foreground/80">{payload.notes}</p> : null}
    {payload.checklist?.length ? <ul className="mt-2 flex flex-col gap-1">
      {payload.checklist.map((entry, index) => {
        const done = editValue(edits, `checklist.${index}.done`, entry.done);
        return <li key={index}><label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" disabled={busy} checked={done} onChange={(event) => setEdit(`checklist.${index}.done`, event.target.checked)} />
          <span className={done ? `${MUTED} line-through` : ""}>{entry.text}</span>
        </label></li>;
      })}
    </ul> : null}
  </>;
}

function Waiting({ payload, edits, setEdit, busy, highlight }: RendererProps<"waiting">) {
  const days = Math.max(1, Math.round((Date.now() - payload.since) / 86_400_000));
  return <>
    <Person name={payload.who.name} detail={payload.who.address} />
    <p className="mt-2 text-[13px]">Waiting on: {payload.what}</p>
    <p className={`text-xs ${MUTED}`}>{days} {days === 1 ? "day" : "days"}{payload.lastContact ? ` · last contact ${day(payload.lastContact)}` : ""}</p>
    {payload.draft ? <DraftBox label="Nudge" value={editValue(edits, "draft.body", payload.draft.body)} onChange={(value) => setEdit("draft.body", value)} disabled={busy} before={highlight?.["draft.body"]} /> : null}
  </>;
}

function Digest({ item, payload, act, busy }: RendererProps<"digest">) {
  const canUndo = item.actions.some((action) => action.id === "undo");
  return <>
    {payload.period ? <div className={`text-xs ${MUTED}`}>{payload.period}</div> : null}
    <ul className="mt-1 flex flex-col divide-y divide-border">
      {payload.entries.map((entry) => (
        <li key={entry.id} className="flex items-center gap-3 py-2 text-[13px]">
          <span className="min-w-0 flex-1">{entry.text}</span>
          {entry.at ? <time className={`text-xs ${MUTED}`}>{time(entry.at)}</time> : null}
          {entry.undoable && canUndo ? <button type="button" disabled={busy} onClick={() => act("undo", { entry: entry.id })} className="text-xs text-primary hover:underline">Undo</button> : null}
        </li>
      ))}
    </ul>
  </>;
}

function GithubPr({ payload, edits, setEdit, busy, highlight }: RendererProps<"github_pr">) {
  return <>
    <div className={`text-xs ${MUTED}`}>{payload.repo} #{payload.number}{payload.state ? ` · ${payload.state}` : ""}</div>
    <div className="mt-0.5 font-semibold">{payload.title}</div>
    {payload.checks ? <div className={`text-xs ${MUTED}`}>{payload.checks.passed} passed · {payload.checks.failed} failed · {payload.checks.pending} pending</div> : null}
    {payload.comment ? <blockquote className="mt-2 border-l-2 border-border pl-3 text-[13px]">
      <div className={`text-xs ${MUTED}`}>{payload.comment.author}{payload.comment.path ? ` · ${payload.comment.path}${payload.comment.line ? `:${payload.comment.line}` : ""}` : ""}</div>
      <p className="whitespace-pre-wrap">{payload.comment.body}</p>
    </blockquote> : null}
    {payload.draft ? <DraftBox label="Your reply" value={editValue(edits, "draft.body", payload.draft.body)} onChange={(value) => setEdit("draft.body", value)} disabled={busy} before={highlight?.["draft.body"]} /> : null}
  </>;
}

function Diff({ payload }: RendererProps<"diff">) {
  return <>
    <div className={`text-xs ${MUTED}`}>{payload.target.label}</div>
    <table className="mt-2 w-full text-[13px]" data-testid="feed-diff">
      <tbody>
        {payload.changes.map((change) => (
          <tr key={change.field} className="border-t border-border align-top">
            <th scope="row" className={`py-1.5 pr-3 text-left font-normal ${MUTED}`}>{change.field}</th>
            <td className="py-1.5 pr-2 text-destructive line-through">{change.before ?? "—"}</td>
            <td className="py-1.5 text-foreground">{change.after ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </>;
}

function SuggestedSchedule({ payload, edits, setEdit, busy }: RendererProps<"suggested_schedule">) {
  return <>
    <p className="text-[13px] text-foreground/80">{payload.pattern}</p>
    <label className={`mt-3 block px-3 py-2 ${SUNK}`}>
      <span className={`block text-[11.5px] ${MUTED}`}>When</span>
      <input disabled={busy} value={editValue(edits, "schedule", payload.schedule)} onChange={(event) => setEdit("schedule", event.target.value)} className="w-full bg-transparent text-[13.5px] outline-none" />
    </label>
    <DraftBox label="What runs" value={editValue(edits, "prompt", payload.prompt)} onChange={(value) => setEdit("prompt", value)} disabled={busy} />
  </>;
}

function Decision({ payload, edits, setEdit, busy }: RendererProps<"decision">) {
  const choice = editValue<string | undefined>(edits, "choice", payload.recommended);
  return <>
    <p className="font-semibold">{payload.question}</p>
    {payload.context ? <div className={`mt-1 text-[13px] ${MUTED}`}><Markdown content={payload.context} /></div> : null}
    <div role="radiogroup" aria-label={payload.question} className="mt-3 flex flex-col gap-1.5">
      {[...payload.options, ...(payload.allowOther ? [{ id: "other", label: "Something else", detail: undefined }] : [])].map((option) => (
        <label key={option.id} className={`flex cursor-pointer gap-2.5 rounded-md border px-3 py-2 text-[13px] ${choice === option.id ? "border-primary/60 bg-primary/10" : "border-border"}`}>
          <input type="radio" name="feed-decision" disabled={busy} checked={choice === option.id} onChange={() => setEdit("choice", option.id)} className="mt-0.5" />
          <span className="min-w-0">
            <span className="font-medium">{option.label}</span>{option.id === payload.recommended ? <span className={`ml-2 text-xs ${MUTED}`}>Recommended</span> : null}
            {option.detail ? <span className={`block text-xs ${MUTED}`}>{option.detail}</span> : null}
          </span>
        </label>
      ))}
    </div>
    {choice === "other" ? <DraftBox label="Your answer" value={editValue(edits, "note", "")} onChange={(value) => setEdit("note", value)} disabled={busy} /> : null}
  </>;
}

/** A brief section's accent from the theme: success, warning and destructive where the theme has them. */
const ACCENTS: Record<FeedBriefAccent, { text: string; bar: string }> = {
  blue: { text: "text-sky-600 dark:text-sky-400", bar: "bg-sky-500" },
  green: { text: "text-success-foreground", bar: "bg-success" },
  amber: { text: "text-warning-text", bar: "bg-warning" },
  violet: { text: "text-violet-600 dark:text-violet-300", bar: "bg-violet-500" },
  red: { text: "text-destructive-text", bar: "bg-destructive" },
  gray: { text: "text-muted-foreground", bar: "bg-muted-foreground/60" },
};

/** A summary's inline Markdown; links open in the browser through the card's `open`. */
function Inline({ nodes, open }: { nodes: BriefInline[]; open: RendererProps["open"] }): ReactNode {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text": return node.text;
      case "code": return <code key={index} className="rounded bg-muted px-1 py-px font-mono text-[0.92em]">{node.text}</code>;
      case "strong": return <strong key={index} className="font-semibold text-foreground"><Inline nodes={node.children} open={open} /></strong>;
      case "em": return <em key={index}><Inline nodes={node.children} open={open} /></em>;
      case "link": return (
        <a key={index} href={node.href} className="font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground"
          onClick={(event) => { event.preventDefault(); open(node.href, node.href); }}>
          <Inline nodes={node.children} open={open} />
        </a>
      );
    }
  });
}

type BriefItemData = Payload<"brief">["sections"][number]["items"][number];

function BriefItem({ item, bar, open }: { item: BriefItemData; bar: string; open: RendererProps["open"] }) {
  return (
    <li data-testid="feed-brief-item" className="relative overflow-hidden rounded-lg border border-border bg-muted/25 py-3 pr-3.5 pl-4">
      <span aria-hidden className={`absolute inset-y-0 left-0 w-[3px] ${bar}`} />
      <div className="text-[14px] font-semibold leading-snug text-foreground">{item.title}</div>
      <p className="mt-1 whitespace-pre-line text-[13.5px] leading-relaxed text-foreground/85"><Inline nodes={parseInline(item.summary)} open={open} /></p>
      {item.source || item.links?.length ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {item.source ? <span data-testid="feed-brief-source" className={`rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium ${MUTED}`}>{item.source}</span> : null}
          {item.links?.map((link) => (
            <button key={link.url} type="button" data-testid="feed-brief-link" title={link.url} onClick={() => open(link.url, link.label)}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
              {link.label}<span aria-hidden className={MUTED}>↗</span>
            </button>
          ))}
        </div>
      ) : null}
    </li>
  );
}

/** A news brief: the lead as a headline, then each section's items as cards under its accented label. */
function Brief({ payload, open }: RendererProps<"brief">) {
  return (
    <div data-testid="feed-brief" className="flex flex-col gap-5">
      {payload.lead ? <p data-testid="feed-brief-lead" className="text-[16px] font-semibold leading-snug text-foreground">{payload.lead}</p> : null}
      {payload.sections.map((section, index) => {
        const accent = ACCENTS[section.accent ?? "gray"] ?? ACCENTS.gray;
        return (
          <section key={index} aria-label={section.label} data-testid="feed-brief-section" data-accent={section.accent ?? "gray"} className="flex flex-col gap-2">
            <h3 className={`flex items-center gap-2 text-[11.5px] font-semibold tracking-[0.06em] uppercase ${accent.text}`}>
              <span aria-hidden className={`size-2 rounded-full ${accent.bar}`} />
              {section.label}
              <span className={`ml-auto font-normal tracking-normal normal-case ${MUTED}`}>{section.items.length}</span>
            </h3>
            <ul className="flex flex-col gap-2">
              {section.items.map((item, at) => <BriefItem key={at} item={item} bar={accent.bar} open={open} />)}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const RENDERERS: { [K in FeedKind]: (props: RendererProps<K>) => ReactNode } = {
  email: Email,
  event: ({ payload }) => <EventBody payload={payload} />,
  invite: ({ payload }) => <EventBody payload={payload} organizer={payload.organizer.name} />,
  task: Task,
  waiting: Waiting,
  digest: Digest,
  github_pr: GithubPr,
  diff: Diff,
  suggested_schedule: SuggestedSchedule,
  decision: Decision,
  // An update's HTML, in the feed's one style; else its Markdown.
  text: ({ payload, open }) => payload.html?.trim()
    ? <FeedHtml html={payload.html} open={open} />
    : <div className="text-[13.5px]"><Markdown content={payload.markdown} /></div>,
  brief: Brief,
  custom: ({ item, payload, open }) => <CustomCard payload={payload} summary={item.summary} onOpen={open} />,
};

/** The kind's body; the plain summary when the payload can't be drawn. */
export function FeedBody(props: Omit<RendererProps, "payload">) {
  const Render = RENDERERS[props.item.kind] as (props: RendererProps) => ReactNode;
  if (!Render) return <p className="text-[13px] text-foreground/80">{props.item.summary}</p>;
  return <RenderGuard fallback={props.item.summary}><Render {...props} payload={props.item.payload as never} /></RenderGuard>;
}

class RenderGuard extends Component<{ fallback: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? <p className="text-[13px] text-foreground/80" data-testid="feed-fallback">{this.props.fallback}</p> : this.props.children; }
}
