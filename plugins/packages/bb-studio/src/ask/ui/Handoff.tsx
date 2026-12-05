// Hand off to thread in the app (designs 7b, 7c). An Instant chat opens in
// the main area like any thread; its header has "Hand off to thread" (⌥⌘↵,
// the command below), and an answer to a request for a change ends with an
// offer card (an ```ask block with `handoff`, drawn by AskFence). Handed off,
// the thread shows a divider above the turn that continued it ("Handed off to
// Work · now a conversation with <Bot>"), with the chat's earlier questions
// and answers above it, open (BB's timeline starts at the move's context
// clear, so they show nowhere else); a chat handed off as a new thread shows
// it above that thread's first message, with them folded.
import type { ExperimentalMessageMetadataProps, PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { errorMessage } from "../../kit/format";
import { openAppPath } from "../../kit/app/nav";
import { useCall } from "../../ui/live";
import { HAND_OFF_KEYS } from "../profiles";
import type { HandoffMark } from "../contract";
import { reloadThreadLookups, useThreadLookup } from "../../ui/thread-header";
import { invalidateAskInfo, knownInstant, loadAskInfo, useAskInfo, useAskInfoRefresh, type AskInfo } from "./use-ask";

type Post = (method: string, input: unknown) => Promise<unknown>;

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const HAND_OFF_HINT = isMac ? HAND_OFF_KEYS : "Ctrl+Alt+↵";

/** Hands chat `id` off; a new thread (the seeded fallback) opens. Says what failed. */
export async function handOffChat(post: Post, id: string, open: (threadId: string) => void): Promise<boolean> {
  try {
    const result = await post("ask.handOff", { id }) as { threadId: string; inPlace: boolean };
    invalidateAskInfo(id);
    if (!result.inPlace) open(result.threadId);
    return true;
  } catch (error) {
    toast.error(errorMessage(error) || "Couldn't hand it off.");
    return false;
  }
}

/** The header button on an Instant chat (7b): "Hand off to thread", ⌥⌘↵ beside it. */
export function handOffAction(post: Post): PluginThreadActionRegistration<ReadonlyMap<string, AskInfo | null>> {
  return {
    id: "hand-off",
    title: "Hand off to thread",
    icon: "Zap",
    group: "studio",
    order: 0,
    placement: "header",
    useData: ({ threadIds }) => {
      const call = useCall();
      useAskInfoRefresh(reloadThreadLookups);
      const load = useCallback((threadId: string) => loadAskInfo(call, threadId), [call]);
      return useThreadLookup(threadIds, load);
    },
    item: ({ thread, data }) => {
      const info = data.get(thread.id);
      if (!info?.instant || !info.id) return null;
      const id = info.id;
      return {
        label: "Hand off to thread",
        detail: `ϟ Instant · ${HAND_OFF_HINT}`,
        icon: "Zap",
        run: async () => { await handOffChat(post, id, (threadId) => openAppPath(`/threads/${encodeURIComponent(threadId)}`)); },
      };
    },
  };
}

/** ⌥⌘↵ on an Instant chat: Hand off to thread. Listed only on one (as far as the app has heard). */
export function handOffCommand(post: Post) {
  return {
    id: "hand-off",
    title: "Hand off to thread",
    defaultShortcut: { key: "Enter", mod: true, alt: true },
    isAvailable: (context: { threadId: string | null }) => knownInstant(context.threadId),
    run: async (context: { threadId: string | null }) => {
      if (!context.threadId || !knownInstant(context.threadId)) return;
      await handOffChat(post, context.threadId, (threadId) => openAppPath(`/threads/${encodeURIComponent(threadId)}`));
    },
  };
}

/** "Handed off to Work · now a conversation with Chief of Staff". */
export function dividerText(mark: Pick<HandoffMark, "profile" | "bot">): string {
  const to = mark.profile ? `Handed off to ${mark.profile.name}` : "Handed off";
  return mark.bot ? `${to} · now a conversation with ${mark.bot}` : to;
}

function Earlier({ items, initiallyOpen }: { items: HandoffMark["earlier"]; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  if (!items.length) return null;
  return (
    <div data-testid="handoff-earlier" className="mb-3 rounded-lg border border-border bg-card/60 px-3 py-2 text-[13px]">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-xs font-medium text-muted-foreground hover:text-foreground">
        {open ? "▾" : "▸"} Earlier in Instant ({items.length})
      </button>
      {open ? (
        <ol className="mt-2 flex flex-col gap-2">
          {items.map((each, index) => (
            <li key={index}>
              <p className="font-medium text-foreground">{each.question}</p>
              <p className="mt-0.5 line-clamp-4 whitespace-pre-wrap text-muted-foreground">{each.answer}</p>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

/** The message's event seq: the BB this ships with passes it to message metadata, but the pinned SDK's types (0.6.104) don't list it. Without it, no divider. */
export const messageSeqOf = (message: ExperimentalMessageMetadataProps["message"]): number | null => {
  const seq = (message as { messageSeq?: unknown }).messageSeq;
  return typeof seq === "number" ? seq : null;
};

/** Above the message the hand-off's divider belongs over (messageMetadata, placement "above"); nothing elsewhere. */
export function HandoffDivider({ message }: ExperimentalMessageMetadataProps) {
  const info = useAskInfo(message.threadId);
  const mark = info?.handoff;
  if (!mark || mark.seq !== messageSeqOf(message)) return null;
  return (
    <div data-testid="handoff-divider" className="w-full">
      <Earlier items={mark.earlier} initiallyOpen={mark.inPlace} />
      <div role="separator" className="my-1.5 flex items-center gap-2 text-[12.5px] text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
        {dividerText(mark)}
      </div>
    </div>
  );
}

/** The offer an answer ends with when it was asked to change something (7b): Hand off to thread, or Not now. */
export function HandoffOffer({ threadId, line }: { threadId: string; line: string }) {
  const call = useCall();
  const navigate = useBbNavigate();
  const info = useAskInfo(threadId);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const instant = !!info?.instant && !!info.id;
  if (dismissed) return null;
  return (
    <div data-testid="handoff-offer" className="my-3 flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card/60 px-3 py-2.5">
      <p className="min-w-0 flex-1 text-[13px] text-foreground">{line}</p>
      {instant ? <>
        <button type="button" data-testid="handoff-offer-go" disabled={busy}
          onClick={() => { setBusy(true); void handOffChat((method, input) => call(method as "ask.handOff", input as { id: string }), info.id!, (id) => navigate.toThread(id)).finally(() => setBusy(false)); }}
          className="inline-flex h-[30px] items-center rounded-md bg-primary px-3 text-[13px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          Hand off to thread
        </button>
        <button type="button" data-testid="handoff-offer-dismiss" onClick={() => setDismissed(true)} className="text-[13px] text-muted-foreground hover:text-foreground">Not now</button>
      </> : <span className="text-xs text-muted-foreground">Handed off</span>}
    </div>
  );
}
