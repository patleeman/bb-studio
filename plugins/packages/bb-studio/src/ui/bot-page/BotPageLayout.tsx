// The one layout of a Bot's pages (Todos, Memory, Library, Automations,
// Archive): the header row "<Page> · <Bot>" with the page's actions on the
// right (PageBar, in BB's title bar where it lends one), then one scrolling
// column of the same width and margins on every page, holding the toolbar
// and the page's groups of rows. A row opens its item in the workbench
// beside the page (open-row.ts).
import type { ReactNode } from "react";
import { openAppPath } from "../../kit/app/index";
import { botPath } from "../bot/selection";
import { PageBar } from "../page-bar";

/**
 * The column's card under a scene theme: the host paints an element marked
 * `data-fork-card="main"` as its main glass card. It is the column's 832 px
 * of content plus 24 px on each side, as tall as the page area, and stays
 * put while the column scrolls over it. With no card layout it draws nothing.
 */
export const BOT_PAGE_CARD_BOX = "mx-auto w-full max-w-[880px]";
export const BOT_PAGE_CARD = `pointer-events-none sticky top-0 -z-10 -mb-[100cqh] h-[100cqh] ${BOT_PAGE_CARD_BOX}`;

/** The content column every Bot page shares: its width and margins. */
export const BOT_PAGE_COLUMN = "mx-auto flex w-full max-w-4xl flex-col gap-5 px-8 pt-5 pb-16 @max-2xl/bot-page:px-4";

export interface BotPageLayoutProps {
  /** The page's name: "Todos", "Memory", "Library", "Automations", "Conversations". */
  title: string;
  /** The Bot the page shows, after the title. */
  bot?: string | null;
  /** The Bot's id: its name in the header opens the Bot's page. */
  botId?: string | null;
  /** The header's actions, on the right. */
  actions?: ReactNode;
  /** The page's BotPageToolbar. */
  toolbar?: ReactNode;
  testId?: string;
  /** A wider column, for a page of cards side by side (Tasks). */
  wide?: boolean;
  /** Panels that fill the page and scroll on their own (Home's list and reading pane), instead of one scrolling column. */
  fill?: boolean;
  children?: ReactNode;
}

const WIDE_CARD = "pointer-events-none sticky top-0 -z-10 -mb-[100cqh] h-[100cqh] mx-auto w-full max-w-[1448px]";
const WIDE_COLUMN = "mx-auto flex w-full max-w-[1400px] flex-col gap-5 px-8 pt-5 pb-16 @max-2xl/bot-page:px-4";

export function BotPageLayout({ title, bot, botId, actions, toolbar, testId, wide = false, fill = false, children }: BotPageLayoutProps) {
  const botDetail = !bot ? undefined : botId
    ? <button type="button" data-testid="bot-page-bot" onClick={() => openAppPath(botPath(botId))} className="max-w-full truncate rounded hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">{bot}</button>
    : bot;
  return (
    <div data-testid={testId} data-bot-page={title} className="studio-root @container/bot-page flex h-full min-h-0 w-full flex-1 flex-col bg-background text-foreground">
      <PageBar title={title} actions={actions} detail={botDetail} column />
      <div className="relative flex min-h-0 flex-1 [container-type:size]">
        {fill ? <div className="flex min-h-0 min-w-0 flex-1 flex-col px-2.5 pt-1 pb-2.5">{toolbar}{children}</div> : (
        <div data-bot-page-scroll="" data-fork-overlay-scroll="" className="isolate min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div aria-hidden data-fork-card="main" data-testid="bot-page-card" className={wide ? WIDE_CARD : BOT_PAGE_CARD} />
          <div className={wide ? WIDE_COLUMN : BOT_PAGE_COLUMN}>
            {toolbar}
            {children}
          </div>
        </div>
        )}
      </div>
    </div>
  );
}

export interface BotPageEmptyAction {
  label: string;
  onClick(): void;
}

/** What a page or group shows when it has nothing: "No files yet", "No files match “q”", with at most one next step and one action. */
export function BotPageEmpty({ title, children, hint, action, testId }: { title?: ReactNode; children?: ReactNode; hint?: ReactNode; action?: BotPageEmptyAction | null; testId?: string }) {
  return (
    <div data-testid={testId} className="flex flex-col items-center gap-1.5 px-2 py-10 text-center">
      <p data-testid="bot-page-empty-title" className="text-sm text-foreground">{title ?? children}</p>
      {hint ? <p data-testid="bot-page-empty-hint" className="max-w-sm text-sm text-muted-foreground">{hint}</p> : null}
      {action ? (
        <button type="button" data-testid="bot-page-empty-action" onClick={action.onClick}
          className="mt-1.5 h-7 rounded-md border border-border px-2.5 text-xs text-foreground hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">{action.label}</button>
      ) : null}
    </div>
  );
}

export function noMatch(plural: string, query: string): string {
  return `No ${plural} match “${query.trim()}”`;
}
