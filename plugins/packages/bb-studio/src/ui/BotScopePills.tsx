// Compact bot-scope pill bar ("All | <Bot 1> | <Bot 2>") shown at the top of
// Home, Memory, and Library when multiple bots exist. Hidden when there is only
// one bot so single-bot views stay uncluttered.
import type { BotSpace } from "../bot/threads-contract";
import { BotAvatar } from "./bot/BotAvatar";

export const ALL_BOTS_SCOPE = "all" as const;
export type BotScopeValue = typeof ALL_BOTS_SCOPE | string;

export type BotScopeOption = Pick<BotSpace, "id" | "name"> & Partial<Pick<BotSpace, "avatar" | "shape" | "color" | "needsYou">>;

export interface BotScopePillsProps {
  bots: readonly BotScopeOption[];
  value: BotScopeValue;
  onChange(next: BotScopeValue): void;
  includeAll?: boolean;
  showNeedsYou?: boolean;
  label?: string;
}

const PILL = "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-state-active aria-pressed:font-medium aria-pressed:text-foreground";

export function BotScopePills({ bots, value, onChange, includeAll = true, showNeedsYou = false, label = "Bot scope" }: BotScopePillsProps) {
  if (bots.length < 2) return null;
  return (
    <div role="group" aria-label={label} data-testid="bot-scope-pills" className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-border bg-foreground/[0.03] p-0.5">
      {includeAll ? (
        <button type="button" data-testid="bot-scope-pill" data-bot-scope={ALL_BOTS_SCOPE} aria-pressed={value === ALL_BOTS_SCOPE}
          onClick={() => onChange(ALL_BOTS_SCOPE)} className={PILL}>
          All
        </button>
      ) : null}
      {bots.map((bot) => (
        <button key={bot.id} type="button" data-testid="bot-scope-pill" data-bot-scope={bot.id} aria-pressed={value === bot.id}
          onClick={() => onChange(bot.id)} className={PILL}>
          {bot.avatar ? <BotAvatar emoji={bot.avatar} shape={bot.shape ?? null} color={bot.color ?? null} size={14} /> : null}
          <span className="max-w-[140px] truncate">{bot.name}</span>
          {showNeedsYou && bot.needsYou ? <span aria-hidden data-testid="bot-scope-needs-you" className="size-1.5 shrink-0 rounded-full bg-warning" /> : null}
        </button>
      ))}
    </div>
  );
}
