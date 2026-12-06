// The New page's profile picker (design 7a), in the composer's action row:
// "ϟ Instant ⌄". A composer action, so BB mounts it in every new-thread
// composer; it draws only while Studio's New page is open (new-page.ts), and
// tells the page the draft so the Instant chats under it filter as you type.
// Its tooltip names Next profile's keys (Shift+Tab in the composer).
import { useComposer } from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import { Icon } from "../../kit/ui/icon";
import { Tooltip } from "../../kit/ui/tooltip";
import { BotAvatar } from "../../ui/bot/BotAvatar";
import { NEXT_PROFILE_KEY, setNewPageDraft, useNewPageBotPicker, useNewPagePicker } from "./new-page";

export function NewBotPicker() {
  const composer = useComposer();
  const botPicker = useNewPageBotPicker();
  if (!botPicker || !botPicker.bots.length || composer.scope.kind !== "new-thread") return null;
  const current = botPicker.botId ? botPicker.bots.find((each) => each.id === botPicker.botId) ?? null : null;
  const neutral = !!botPicker.readOnly;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="new-bot-picker" data-bot-neutral={neutral ? "" : undefined}
          aria-label={neutral ? "Bot: none (Instant)" : `Bot: ${current ? current.name : "Plain thread"}`}
          className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${neutral ? "text-muted-foreground opacity-75 hover:opacity-100" : "text-foreground"}`}>
          {neutral
            ? <Icon name="MessageSquare" className="size-3.5 text-muted-foreground" />
            : current
              ? <BotAvatar emoji={current.avatar} shape={current.shape} color={current.color} size={16} />
              : <Icon name="MessageSquare" className="size-3.5 text-muted-foreground" />}
          <span className="max-w-[140px] truncate">{neutral ? "No bot" : current ? current.name : "Plain thread"}</span>
          <Icon name="ChevronDown" className="size-3 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        {botPicker.bots.map((each) => (
          <DropdownMenuItem key={each.id} data-testid="new-bot-option" data-bot-id={each.id} onSelect={() => botPicker.pick(each.id)} className="flex items-center gap-2">
            <BotAvatar emoji={each.avatar} shape={each.shape} color={each.color} size={16} />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{each.name}</span>
            {botPicker.botId === each.id ? <Icon name="Check" className="size-3.5 shrink-0" /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="new-bot-option" data-bot-id="none" onSelect={() => botPicker.pick(null)} className="flex items-center gap-2">
          <Icon name="MessageSquare" className="size-4 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-[13px]">Plain thread</span>
          {botPicker.botId === null ? <Icon name="Check" className="size-3.5 shrink-0" /> : null}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ProfilePicker() {
  const composer = useComposer();
  const picker = useNewPagePicker();
  const onNewPage = !!picker && composer.scope.kind === "new-thread";
  const text = composer.text;
  useEffect(() => { if (onNewPage) setNewPageDraft(text); }, [onNewPage, text]);
  if (!picker || !onNewPage) return null;
  const { current, profiles, pick } = picker;
  return (
    <>
      <DropdownMenu>
        <Tooltip label={`Next profile: ${NEXT_PROFILE_KEY}`} side="top">
          <DropdownMenuTrigger asChild>
            <button type="button" data-testid="profile-picker" aria-label={`Profile: ${current.name}`} aria-keyshortcuts="Shift+Tab"
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[13px] font-medium text-foreground hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
              <span aria-hidden className={current.changes === "off" ? "text-warning" : undefined}>{current.icon}</span>
              <span>{current.name}</span>
              <Icon name="ChevronDown" className="size-3 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="start" className="w-72">
          {profiles.map((profile) => (
            <DropdownMenuItem key={profile.id} data-testid="profile-option" data-profile-id={profile.id} onSelect={() => pick(profile.id)} className="flex items-start gap-2">
              <span aria-hidden className={`w-4 text-center ${profile.changes === "off" ? "text-warning" : ""}`}>{profile.icon}</span>
              <span className="min-w-0 flex-1">
                <b className="block text-[13px] font-medium">{profile.name}</b>
                {profile.description ? <span className="block truncate text-xs text-muted-foreground">{profile.description}</span> : null}
              </span>
              {profile.id === current.id ? <Icon name="Check" className="size-3.5" /> : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <NewBotPicker />
    </>
  );
}
