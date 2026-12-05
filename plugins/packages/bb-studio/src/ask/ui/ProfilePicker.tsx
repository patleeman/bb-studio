// The New page's profile picker (design 7a), in the composer's action row:
// "ϟ Instant ⌄". A composer action, so BB mounts it in every new-thread
// composer; it draws only while Studio's New page is open (new-page.ts), and
// tells the page the draft so the Instant chats under it filter as you type.
// Its tooltip names Next profile's keys (Shift+Tab in the composer).
import { useComposer } from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import { Icon } from "../../kit/ui/icon";
import { Tooltip } from "../../kit/ui/tooltip";
import { NEXT_PROFILE_KEY, setNewPageDraft, useNewPagePicker } from "./new-page";

export function ProfilePicker() {
  const composer = useComposer();
  const picker = useNewPagePicker();
  const onNewPage = !!picker && composer.scope.kind === "new-thread";
  const text = composer.text;
  useEffect(() => { if (onNewPage) setNewPageDraft(text); }, [onNewPage, text]);
  if (!picker || !onNewPage) return null;
  const { current, profiles, pick } = picker;
  return (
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
  );
}
