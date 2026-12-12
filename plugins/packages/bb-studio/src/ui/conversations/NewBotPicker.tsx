// The New page's inline Bot destination picker in the composer's action row.
import { useComposer } from "@get-bb/plugin-sdk/app";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import { Icon } from "../../kit/ui/icon";
import { BotAvatar } from "../bot/BotAvatar";
import { useNewPageBotPicker } from "./new-page";

export function NewBotPicker() {
  const composer = useComposer();
  const botPicker = useNewPageBotPicker();
  if (!botPicker || !botPicker.bots.length || composer.scope.kind !== "new-thread") return null;
  const current = botPicker.botId ? botPicker.bots.find((each) => each.id === botPicker.botId) ?? null : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="new-bot-picker"
          aria-label={`Destination: ${current ? current.name : "Threads"}`}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-foreground hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          {current
            ? <BotAvatar emoji={current.avatar} shape={current.shape} color={current.color} size={16} />
            : <Icon name="MessageSquare" className="size-3.5 text-muted-foreground" />}
          <span className="max-w-[140px] truncate">{current ? current.name : "Threads"}</span>
          <Icon name="ChevronDown" className="size-3 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuItem data-testid="new-bot-option" data-bot-id="none" onSelect={() => botPicker.pick(null)} className="flex items-center gap-2">
          <Icon name="MessageSquare" className="size-4 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">Threads</span>
          {botPicker.botId === null ? <Icon name="Check" className="size-3.5 shrink-0" /> : null}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {botPicker.bots.map((each) => (
          <DropdownMenuItem key={each.id} data-testid="new-bot-option" data-bot-id={each.id} onSelect={() => botPicker.pick(each.id)} className="flex items-center gap-2">
            <BotAvatar emoji={each.avatar} shape={each.shape} color={each.color} size={16} />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{each.name}</span>
            {botPicker.botId === each.id ? <Icon name="Check" className="size-3.5 shrink-0" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
