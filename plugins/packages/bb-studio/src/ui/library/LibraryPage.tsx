// The Library (6f): "the Bot's files", the root page of Studio's nav panel,
// on the Bot-page template (src/ui/bot-page). Everything the current Bot and
// its workers made, newest first, one line each with its kind, where it came
// from ("made in Launch prep", "by Fable lead") and its age. Grouped by
// conversation (default; the group's title opens it), kind or date; a
// search field, pills (Starred and each kind, App with Interactive and Saved under it) and a Group by menu. A group shows 8 rows, then "N more"; near-identical files from one
// source are one row with a count. A file opens as a tab in the workbench
// beside the page; a kind with no workbench view opens at its own address.
// Rules in library-model.ts; data from bot_library.
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useState } from "react";
import type { LibraryItem } from "../../bot/threads-contract";
import { useNow } from "../../kit/app/visible-poll";
import { NoDragStyle } from "../../kit/ui/no-drag";
import { useCurrentBot } from "../conversations/state";
import { MenuSelect } from "../menu-select";
import { ItemIcon } from "../item-row";
import { shortAge } from "../conversations/model";
import { useLive } from "../live";
import { BotPageEmpty, BotPageGroup, BotPageLayout, BotPageRow, BotPageToolbar, useBotPageQuery, useRowOpen } from "../bot-page";
import { ALL_BOTS_SCOPE, BotScopePills, type BotScopeValue } from "../BotScopePills";
import { ALL_BOTS_ID } from "../../feed/contract";
import { foldRows, LIBRARY_APP_TYPES, LIBRARY_GROUPS, LIBRARY_KINDS, libraryEmpty, libraryGroups, libraryMeta, type LibraryAppType, type LibraryEmpty, type LibraryGroupBy, type LibraryKindFilter } from "./library-model";

const GROUP_KEY = "studio.library.group";

/** The Studio kind whose icon a file shows. */
const iconKind = (item: LibraryItem): string => item.kind === "whiteboard" ? "drawing" : item.kind === "app" ? item.type ?? "mini" : item.kind === "other" ? item.type ?? "page" : item.kind === "artifact" && (item.format === "markdown" || item.format === "text") ? "page" : item.kind;

function readGroup(): LibraryGroupBy {
  try { const value = localStorage.getItem(GROUP_KEY); return value === "kind" || value === "date" ? value : "conversation"; } catch { return "conversation"; }
}

export function LibraryPage() {
  const navigate = useBbNavigate();
  const rowOpen = useRowOpen();
  const chosen = useCurrentBot();
  const spaces = useLive("bot_spaces", {}, { pollMs: 120_000 });
  const bots = useMemo(() => (Array.isArray(spaces.data?.bots) ? spaces.data.bots : []), [spaces.data]);
  const multiBot = bots.length >= 2;
  const activeBotId = chosen ?? spaces.data?.currentBotId ?? bots[0]?.id ?? undefined;
  const [scope, setScope] = useState<BotScopeValue | null>(null);
  const effectiveScope: BotScopeValue = scope ?? (multiBot ? ALL_BOTS_SCOPE : (activeBotId ?? ALL_BOTS_SCOPE));
  const isAll = multiBot && effectiveScope === ALL_BOTS_SCOPE;
  const selectedBotId = isAll ? undefined : (effectiveScope === ALL_BOTS_SCOPE ? activeBotId : effectiveScope);
  const bot = selectedBotId ? bots.find((each) => each.id === selectedBotId) ?? bots[0] ?? null : null;
  const botsById = useMemo(() => new Map(bots.map((each) => [each.id, each])), [bots]);
  const queryBotId = isAll ? ALL_BOTS_ID : selectedBotId;
  const library = useLive("bot_library", queryBotId ? { botId: queryBotId } : {}, { pollMs: 120_000 });
  const [query, setQuery] = useBotPageQuery();
  const [kind, setKind] = useState<LibraryKindFilter>("all");
  const [appType, setAppType] = useState<LibraryAppType>("all");
  const [groupBy, setGroupBy] = useState<LibraryGroupBy>(readGroup);
  const now = useNow(60_000);
  useEffect(() => { try { localStorage.setItem(GROUP_KEY, groupBy); } catch { /* private mode */ } }, [groupBy]);
  const items = library.data?.items ?? NO_ITEMS;
  const botName = isAll ? undefined : bot?.name;
  const groups = useMemo(() => libraryGroups(items, { query, kind, appType, groupBy, botName }, now), [items, query, kind, appType, groupBy, botName, now]);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());

  return (
    <BotPageLayout testId="library" title="Library" bot={isAll ? undefined : bot?.name} botId={isAll ? undefined : bot?.id}
      toolbar={
        <div className="flex flex-col gap-3">
          {multiBot ? <div className="flex items-center"><BotScopePills bots={bots} value={effectiveScope} onChange={setScope} /></div> : null}
          <BotPageToolbar<LibraryKindFilter, LibraryAppType> search={{ value: query, onChange: setQuery, placeholder: "Search Library" }}
            filter={{ label: "Show", value: kind, options: LIBRARY_KINDS, onChange: (next) => { setKind(next); setAppType("all"); } }}
            subFilter={kind === "app" ? { label: "App type", value: appType, options: LIBRARY_APP_TYPES, onChange: setAppType } : null}
            menus={<MenuSelect<LibraryGroupBy> testId="library-group" label="Group by" value={groupBy} choices={LIBRARY_GROUPS} onChange={setGroupBy} className="h-8 text-sm" />} />
        </div>
      }>
      <NoDragStyle />
      {groups.map((group) => {
        const { shown, more } = foldRows(group.rows, unfolded.has(group.key));
        return (
          <BotPageGroup key={group.key} testId="library-group-section" label={group.title} count={group.items.length}
            title={group.threadId
              ? <button type="button" onClick={() => navigate.toThread(group.threadId!)} className="truncate text-left hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">{group.title}</button>
              : group.title}>
            {shown.map(({ key, item, count }) => {
              const ownerBot = isAll && item.botId ? botsById.get(item.botId) ?? null : null;
              return (
                <BotPageRow key={key} testId="library-row" data={{ "data-count": String(count) }} icon={<ItemIcon kind={iconKind(item)} />}
                  title={
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{item.title}</span>
                      {count > 1 ? <span data-testid="library-count" aria-label={`${count} like it`} className="shrink-0 text-xs tabular-nums text-muted-foreground">×{count}</span> : null}
                      {ownerBot ? <span data-testid="library-bot-badge" className="shrink-0 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10.5px] font-normal leading-none text-muted-foreground">{ownerBot.name}</span> : null}
                    </span>
                  }
                  titleText={count > 1 ? `${item.title} (the newest of ${count} like it)` : item.title}
                  meta={[...libraryMeta(item, groupBy, ownerBot?.name ?? botName), shortAge(item.updatedAt, now)].join(" · ")}
                  disabled={!item.href} {...(item.href ? rowOpen(item.href, item.title) : {})} />
              );
            })}
            {more ? (
              <button type="button" data-testid="library-more" onClick={() => setUnfolded((open) => new Set([...open, group.key]))}
                className="flex h-8 items-center rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none">{more} more in {group.title}</button>
            ) : null}
          </BotPageGroup>
        );
      })}
      {library.data && !groups.length ? <LibraryEmptyState empty={libraryEmpty({ query, kind, appType, total: items.length })}
        onClear={() => setQuery("")} onAll={() => { setKind("all"); setAppType("all"); }} /> : null}
      {!library.data && library.error ? <p role="alert" className="px-2 py-6 text-sm text-destructive">{library.error}</p> : null}
    </BotPageLayout>
  );
}

const NO_ITEMS: LibraryItem[] = [];

function LibraryEmptyState({ empty, onClear, onAll }: { empty: LibraryEmpty; onClear(): void; onAll(): void }) {
  const action = empty.action === "clear" ? { label: "Clear search", onClick: onClear } : empty.action === "all" ? { label: "Show all files", onClick: onAll } : null;
  return <BotPageEmpty testId="library-empty" title={empty.title} hint={empty.hint} action={action} />;
}
