// An Instant chat's source line for its header; and the ```ask blocks its
// answers write, drawn by the code-fence renderer in the chat's own thread
// (BB draws the rest of the answer): product cards, source chips, and the
// Hand off to thread offer (Handoff.tsx).
import type { ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { hostOf, parseAskBlock, type AskBlock, type AskCard } from "../answer";
import type { AskView } from "../contract";
import { useIsAskThread } from "./use-ask";
import { HandoffOffer } from "./Handoff";

/** "ϟ Instant · GPT-6 Luna · web, Memex": the source line. */
export function sourceLine(ask: Pick<AskView, "modelLabel" | "tools">, extraTools: readonly string[] = []): string {
  const tools = [...ask.tools];
  for (const tool of extraTools) if (!tools.includes(tool)) tools.push(tool);
  return ["ϟ Instant", ask.modelLabel, tools.join(", ")].filter(Boolean).join(" · ");
}

/** A card's picture: a model-written URL, so it loads only when asked (loading it tells that server the answer was read). */
function CardImage({ url }: { url: string }) {
  const [shown, setShown] = useState(false);
  if (shown) return <img src={url} alt="" loading="lazy" referrerPolicy="no-referrer" data-testid="ask-card-image" className="mb-2 aspect-[4/3] w-full rounded-md bg-muted object-cover" />;
  return (
    <button type="button" data-testid="ask-card-image-placeholder" onClick={() => setShown(true)} title={url}
      className="mb-2 grid aspect-[4/3] w-full place-items-center rounded-md bg-muted px-2 text-center text-xs text-muted-foreground hover:text-foreground">
      Image from {hostOf(url)}
    </button>
  );
}

function Card({ card }: { card: AskCard }) {
  const facts = [card.price, ...(card.specs ?? [])].filter(Boolean).join(" · ");
  const text = (
    <>
      <b className="block truncate text-[13px] font-medium text-foreground">{card.title}</b>
      {facts ? <span className="mt-0.5 block truncate text-xs text-muted-foreground">{facts}</span> : null}
      {card.note ? <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">{card.note}</span> : null}
    </>
  );
  return (
    <div data-testid="ask-card" className="block min-w-0 rounded-lg border border-border bg-background/40 p-2.5 text-left">
      {card.image ? <CardImage url={card.image} /> : null}
      {card.url ? <a href={card.url} target="_blank" rel="noreferrer" className="block rounded-sm hover:underline">{text}</a> : text}
    </div>
  );
}

export function SourceChips({ sources, max = 3 }: { sources: AskBlock["sources"]; max?: number }) {
  if (!sources.length) return null;
  const shown = sources.slice(0, max);
  return (
    <div data-testid="ask-sources" className="mt-3 flex flex-wrap items-center gap-1.5">
      {shown.map((source) => (
        <a key={source.url} href={source.url} target="_blank" rel="noreferrer" title={source.title}
          className="inline-flex h-6 max-w-[14rem] items-center gap-1 truncate rounded-full bg-muted px-2.5 text-xs text-muted-foreground hover:text-foreground">
          {hostOf(source.url)}
        </a>
      ))}
      {sources.length > shown.length ? <span className="text-xs text-muted-foreground">+{sources.length - shown.length}</span> : null}
    </div>
  );
}

/** A ```ask block: its cards in a grid, its sources as chips, and a hand-off offer. While it streams, nothing (the cards come whole). */
export function AskBlockView({ block, threadId = null }: { block: AskBlock | null; threadId?: string | null }) {
  if (!block) return null;
  return (
    <div data-testid="ask-block" className="my-3">
      {block.cards.length ? <div className="grid grid-cols-2 gap-2 @3xl:grid-cols-4">{block.cards.map((card, index) => <Card key={`${card.title}-${index}`} card={card} />)}</div> : null}
      <SourceChips sources={block.sources} />
      {block.handoff && threadId ? <HandoffOffer threadId={threadId} line={block.handoff} /> : null}
    </div>
  );
}

/** Code-fence renderer for ```ask in a thread (an Instant chat's, handed off or not; any other agent's stays code). */
export function AskFence({ code, status, message, Original }: Pick<ExperimentalCodeFenceRendererProps, "code" | "status" | "message" | "Original">) {
  // Only an Instant chat's thread draws its blocks; anywhere else a ```ask fence stays BB's code block.
  const isAsk = useIsAskThread(message.threadId);
  if (!isAsk) return <Original />;
  if (status === "streaming") return null;
  const block = parseAskBlock(code);
  return block ? <AskBlockView block={block} threadId={message.threadId} /> : <Original />;
}
