// The follow-up bar under an ask: "Ask [Quick ⌄] a follow-up…", Home's
// "Ask [who ⌄]" bar with Quick picked. The picker sets the model for the
// next question (Quick lets Ask choose: the fast model for facts, the strong
// one for reasoning) or keeps the ask as a thread.
import { useState, type RefObject } from "react";
import { errorMessage } from "../../kit/format";
import { Icon } from "../../kit/ui/icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import type { AskModelOption } from "../contract";
import { useAskModels } from "./use-ask";

export type AskChoice = { kind: "auto" } | { kind: "pick"; option: AskModelOption };

/** What ask.start or ask.send take for a choice. */
export function choiceInput(choice: AskChoice): { tier?: "fast" | "strong"; pick?: { providerId: string; model: string } } {
  if (choice.kind === "auto") return {};
  return choice.option.tier ? { tier: choice.option.tier } : { pick: { providerId: choice.option.providerId, model: choice.option.model } };
}

export function choiceLabel(choice: AskChoice): string {
  return choice.kind === "auto" ? "Quick" : choice.option.label;
}

/** The Quick ⌄ chip and its menu. */
export function QuickPicker({ choice, onChoice, onKeep, testId = "ask-picker" }: { choice: AskChoice; onChoice(choice: AskChoice): void; onKeep?: () => void; testId?: string }) {
  const models = useAskModels();
  const tiered: AskModelOption[] = [];
  if (models?.fast) tiered.push({ ...models.fast, tier: "fast" });
  if (models?.strong) tiered.push({ ...models.strong, tier: "strong" });
  const others = (models?.options ?? []).filter((option) => !tiered.some((each) => each.providerId === option.providerId && each.model === option.model));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid={testId} className="inline-flex h-6 shrink-0 items-center gap-1 rounded-[5px] bg-muted px-2 text-xs font-medium text-foreground">
          {choiceLabel(choice)}<Icon name="ChevronDown" className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
        <DropdownMenuItem onSelect={() => onChoice({ kind: "auto" })}>Quick<span className="ml-3 text-[11px] text-muted-foreground">picks the model</span></DropdownMenuItem>
        {tiered.map((option) => (
          <DropdownMenuItem key={`${option.tier}`} onSelect={() => onChoice({ kind: "pick", option })}>
            {option.label}<span className="ml-3 text-[11px] text-muted-foreground">{option.tier === "fast" ? "quick facts" : "reasoning"}</span>
          </DropdownMenuItem>
        ))}
        {others.length ? <><DropdownMenuSeparator /><DropdownMenuLabel className="text-[11px] text-muted-foreground">Other models</DropdownMenuLabel></> : null}
        {others.map((option) => <DropdownMenuItem key={`${option.providerId}/${option.model}`} onSelect={() => onChoice({ kind: "pick", option: { ...option, tier: null } })}>{option.label}</DropdownMenuItem>)}
        {onKeep ? <><DropdownMenuSeparator /><DropdownMenuItem data-testid="ask-picker-keep" onSelect={onKeep}>Keep as thread</DropdownMenuItem></> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The follow-up bar. `send` gets the question and the picker's choice. */
export function AskFollowUp({ send, onKeep, inputRef, label = "Follow up", disabled = false }: {
  send(text: string, choice: AskChoice): Promise<void>;
  onKeep?: () => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  label?: string;
  disabled?: boolean;
}) {
  const [text, setText] = useState("");
  const [choice, setChoice] = useState<AskChoice>({ kind: "auto" });
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const submit = async () => {
    const question = text.trim();
    if (!question || sending) return;
    setSending(true); setError(null);
    try { await send(question, choice); setText(""); } catch (caught) { setError(errorMessage(caught)); } finally { setSending(false); }
  };
  return (
    <section aria-label={label} data-testid="ask-follow-up" className="shrink-0 border-t border-border bg-background/60 px-5 pt-2.5 pb-3.5">
      <div className="flex items-center gap-2 text-xs text-muted-foreground"><Icon name="Search" className="size-3.5" /><span>{label}</span></div>
      {error ? <p role="alert" className="mt-2 text-xs text-destructive">{error}</p> : null}
      <form className="mt-2.5 flex h-[38px] items-center gap-2 rounded-lg border border-border bg-card pr-1.5 pl-3 text-[13px] text-muted-foreground focus-within:ring-2 focus-within:ring-ring"
        onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <span>Ask</span>
        <QuickPicker choice={choice} onChoice={setChoice} {...(onKeep ? { onKeep } : {})} />
        <input ref={inputRef} value={text} onChange={(event) => setText(event.target.value)} placeholder="a follow-up…" aria-label="Ask a follow-up" maxLength={20_000} disabled={disabled}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); event.currentTarget.blur(); }
            else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); event.currentTarget.form?.requestSubmit(); }
          }}
          data-testid="ask-follow-up-input" className="h-full min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
        <button type="submit" aria-label="Ask" disabled={!text.trim() || sending} className="grid size-[26px] place-items-center rounded-md bg-muted text-muted-foreground enabled:hover:text-foreground disabled:opacity-50">
          <Icon name="ArrowRight" className="size-3.5" />
        </button>
      </form>
    </section>
  );
}
