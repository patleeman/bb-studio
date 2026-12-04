// An ask's answer (Ask v1): the "Used:" line, the Markdown, and the ```ask
// blocks drawn as product cards and source chips. Home's pane, the
// workbench tab and the code-fence renderer in threads all draw it.
import { Markdown, type ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { Icon } from "../../kit/ui/icon";
import { hostOf, parseAskBlock, segmentsOf, sourcesOf, splitUsed, type AskBlock, type AskCard } from "../answer";
import type { AskExchangeView, AskView } from "../contract";

/** "Ask · Sonnet 5.5 · web, Memex": the source line. */
export function sourceLine(ask: Pick<AskView, "modelLabel" | "tools">, extraTools: readonly string[] = []): string {
  const tools = [...ask.tools];
  for (const tool of extraTools) if (!tools.includes(tool)) tools.push(tool);
  return ["Ask", ask.modelLabel, tools.join(", ")].filter(Boolean).join(" · ");
}

export function UsedLine({ used }: { used: string | null }) {
  if (!used) return null;
  return (
    <p data-testid="ask-used" className="mt-1.5 text-[12.5px] leading-snug text-muted-foreground">
      <span className="font-medium text-primary">Used:</span> {used}
    </p>
  );
}

function Card({ card }: { card: AskCard }) {
  const facts = [card.price, ...(card.specs ?? [])].filter(Boolean).join(" · ");
  const body = (
    <>
      {card.image ? <img src={card.image} alt="" loading="lazy" className="mb-2 aspect-[4/3] w-full rounded-md bg-muted object-cover" /> : null}
      <b className="block truncate text-[13px] font-medium text-foreground">{card.title}</b>
      {facts ? <span className="mt-0.5 block truncate text-xs text-muted-foreground">{facts}</span> : null}
      {card.note ? <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">{card.note}</span> : null}
    </>
  );
  const box = "block min-w-0 rounded-lg border border-border bg-background/40 p-2.5 text-left";
  return card.url
    ? <a href={card.url} target="_blank" rel="noreferrer" data-testid="ask-card" className={`${box} hover:bg-state-hover`}>{body}</a>
    : <div data-testid="ask-card" className={box}>{body}</div>;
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

/** A ```ask block: its cards in a grid, its sources as chips. While it streams, nothing (the cards come whole). */
export function AskBlockView({ block }: { block: AskBlock | null }) {
  if (!block) return null;
  return (
    <div data-testid="ask-block" className="my-3">
      {block.cards.length ? <div className="grid grid-cols-2 gap-2 @3xl:grid-cols-4">{block.cards.map((card, index) => <Card key={`${card.title}-${index}`} card={card} />)}</div> : null}
      <SourceChips sources={block.sources} />
    </div>
  );
}

/** The answer's body (its Used line drawn apart, by the caller). Links it cited become chips when no block lists sources. */
export function AnswerBody({ text, streaming }: { text: string; streaming: boolean }) {
  const segments = segmentsOf(text);
  const blockSources = segments.some((segment) => segment.kind === "block" && (segment.block?.sources.length ?? 0) > 0);
  const linked = blockSources || streaming ? [] : sourcesOf(text);
  return (
    <div data-testid="ask-answer" className="text-[13.5px] leading-relaxed text-foreground">
      {segments.map((segment, index) => segment.kind === "markdown"
        ? <Markdown key={index} content={segment.text} />
        : segment.open ? null : <AskBlockView key={index} block={segment.block} />)}
      {streaming ? <span aria-hidden className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[2px] animate-pulse bg-foreground/70" /> : null}
      <SourceChips sources={linked} />
    </div>
  );
}

/** One exchange's answer: its status while it works, the Used line, the body, a failure. */
export function ExchangeAnswer({ exchange, showUsed = true }: { exchange: AskExchangeView; showUsed?: boolean }) {
  const { used, body } = splitUsed(exchange.answer);
  const waiting = !exchange.done && !body.trim();
  return (
    <div className="min-w-0">
      {showUsed ? <UsedLine used={used} /> : null}
      {waiting ? (
        <p data-testid="ask-working" className="mt-2 flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <Icon name="Loading" className="size-3.5 animate-spin" />{exchange.running ? `Looking it up (${exchange.running})…` : "Thinking…"}
        </p>
      ) : <div className="mt-2"><AnswerBody text={body} streaming={!exchange.done} /></div>}
      {exchange.running && !waiting ? <p className="mt-1 text-xs text-muted-foreground">Looking it up ({exchange.running})…</p> : null}
      {exchange.failed ? <p role="alert" className="mt-2 text-[12.5px] text-destructive">{exchange.failed}</p> : null}
    </div>
  );
}

/** Code-fence renderer for ```ask in a thread (a kept ask, or any agent that writes one). */
export function AskFence({ code, status, Original }: Pick<ExperimentalCodeFenceRendererProps, "code" | "status" | "Original">) {
  if (status === "streaming") return null;
  const block = parseAskBlock(code);
  return block ? <AskBlockView block={block} /> : <Original />;
}
