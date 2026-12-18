// The Studio collection: one searchable, filterable list of items of any
// kind, sorted and optionally grouped. Studio renders it for every installed add-on; an add-on that
// keeps its own page renders it alone for its own kind.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { plural, untitled } from "../format";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Icon } from "../ui/icon";
import { cn } from "../ui/utils";
import { searchEscape } from "../ui/search-escape";
import { Checkbox, EmptyState, PageColumn, type Project } from "./pieces";
import { BarCrumb, StudioBar } from "./item-header";
import { itemKey, nextSort, type CollectionItem, type CollectionKind, type GroupBy, type SortKey } from "./selection";
import type { CollectionTag } from "./tags";
import { useOpenTarget } from "./move";
import { ContentSearchStatus } from "./content-search-status";
import {
  UNTAGGED,
  type CollectionFilter,
  type CollectionHandlers,
  type CreateMenuItem,
  type LeadingGroup,
} from "./collection-types";
import { useCollectionState } from "./use-collection-state";
import {
  CollectionBulkBar,
  CollectionDisplayMenu,
  CollectionFilterBar,
  CollectionNewButton,
  CollectionRowMenuItems,
} from "./collection-menus";
import { CollectionGroupHeader, CollectionRow, rowKey } from "./collection-row";

export type { CollectionTag } from "./tags";
export { groupItems, itemKey, type ActionResults, type CollectionItem, type CollectionKind, type GroupBy, type Sort } from "./selection";
export type { CollectionFilter, CollectionHandlers, CreateMenuItem, LeadingGroup } from "./collection-types";

const INITIAL_VISIBLE = 40;
const VISIBLE_STEP = 40;
const EMPTY_COLUMNS: readonly { id: string; label: string }[] = [];
const GRID_COLUMNS = "[grid-template-columns:var(--cols)] @max-3xl/list:[grid-template-columns:var(--cols-narrow)]";

export function CollectionPage({
  title,
  kinds,
  items,
  error,
  projects,
  defaultProjectId,
  storageKey,
  tags,
  kind: kindFilter,
  onKindChange,
  isSelectable,
  notice,
  headerActions,
  createItems,
  handlers,
  filter,
  defaultGroupBy = "none",
  leadingGroup = null,
}: {
  title: string;
  kinds: readonly CollectionKind[];
  /** null while loading. */
  items: readonly CollectionItem[] | null;
  error?: string | null;
  projects: readonly Project[];
  /** Where new items go when the filter doesn't pick a project. */
  defaultProjectId: string | null;
  /** Prefix for remembered view and filter choices. */
  storageKey: string;
  /** Every tag, or undefined when the collection has no tags. */
  tags?: readonly CollectionTag[];
  /** The kind filter; "all" or a kind id. */
  kind: string;
  onKindChange(kind: string): void;
  /** Items that can't be picked, with the reason shown on hover. */
  isSelectable?(item: CollectionItem): true | string;
  /** Shown under the header, e.g. a one-time tip. */
  notice?: ReactNode;
  /** Extra buttons beside New, e.g. a settings menu. */
  headerActions?: ReactNode;
  /** The empty state's New menu, in order; `separated` draws a line above an entry. */
  createItems?: readonly CreateMenuItem[];
  handlers: CollectionHandlers;
  filter?: CollectionFilter;
  /** The grouping until the user picks one. */
  defaultGroupBy?: GroupBy;
  /** Items shown first in their own group; the rest follow, grouped as chosen. */
  leadingGroup?: LeadingGroup | null;
}) {
  const { open: openTarget, anchor: splitAnchor } = useOpenTarget();
  const state = useCollectionState({
    kinds,
    items,
    projects,
    defaultProjectId,
    storageKey,
    tags,
    kindFilter,
    isSelectable,
    handlers,
    filter,
    defaultGroupBy,
    leadingGroup,
  });

  const {
    query, setQuery,
    project, setProject,
    setGroupBy,
    collapsed, setCollapsed,
    tagFilter, setTagFilter,
    renaming, setRenaming,
    archived, setArchived,
    sort, setSort,
    search, contentMatches, searched,
    selected, setSelected,
    confirmDelete, setConfirmDelete,
    working,
    rowContext, setRowContext,
    kindById, kindOf, activeKind, single, canArchive,
    projectLabel, kindLabel,
    tagging, tagById, activeTag, tagged,
    groupable, grouping, groups,
    selectable, selectableKeys, chosen, allChecked,
    byKey, shown,
    toggle, clear, run, move, archive, remove, act, tag, createTag, pickTag,
    newProject,
  } = state;

  const rowMenuItems = (item: CollectionItem) => (
    <CollectionRowMenuItems
      item={item}
      kind={kindOf(item)}
      projects={projects}
      tagging={tagging}
      tags={tags ?? []}
      handlers={handlers}
      openTarget={openTarget}
      onAct={act}
      onMove={move}
      onTag={tag}
      onCreateTag={createTag}
      onArchive={archive}
      onRemove={remove}
    />
  );

  const parentLine = (item: CollectionItem) => {
    const parent = item.parentId ? byKey.get(`${item.pluginId}:${item.parentId}`) : undefined;
    return parent ? `in ${parent.icon ? `${parent.icon} ` : ""}${untitled(parent.title)}` : null;
  };
  const selectionLabel = (item: CollectionItem) => {
    const verdict = selectable(item);
    return verdict === true ? undefined : verdict;
  };

  // Bulk actions: shared ones, then a kind's own when every pick is that kind.
  const chosenKinds = [...new Set(chosen.map((item) => `${item.pluginId}:${item.kind}`))];
  const chosenKind = chosenKinds.length === 1 ? kindById.get(chosenKinds[0]!) : undefined;
  const allArchivable = chosen.length > 0 && chosen.every((item) => kindOf(item)?.capabilities?.archive ?? kindOf(item)?.canArchive);

  const columns = single?.columns ?? EMPTY_COLUMNS;
  // A column the rows are grouped by would repeat the group header.
  const showKind = !single && grouping !== "kind";
  const showProject = grouping !== "project";
  // Tags get their own column when the collection has any; it goes with Kind.
  const showTags = tagged;
  // Below 48rem of list width the Kind and Tags columns go (the tile shows
  // the kind, chips follow the name); below 36rem rows stack into a name and a menu.
  const gridTemplate = useMemo<CSSProperties>(() => {
    const template = (wide: boolean) =>
      `minmax(0,1fr)${wide && showKind ? " 110px" : ""}${showProject ? " minmax(0,140px)" : ""}${wide && showTags ? " 150px" : ""}${columns.map(() => " 90px").join("")} 120px`;
    return { "--cols": template(true), "--cols-narrow": template(false) } as CSSProperties;
  }, [showKind, showProject, showTags, columns]);
  const gridColumns = GRID_COLUMNS;

  const handleContextMenu = useCallback(
    (target: CollectionItem, x: number, y: number) => setRowContext({ item: target, x, y, align: "start" }),
    [setRowContext],
  );
  const handleOpenMenu = useCallback(
    (target: CollectionItem, x: number, y: number) =>
      setRowContext((current) =>
        current && current.align === "end" && itemKey(current.item) === itemKey(target)
          ? null
          : { item: target, x, y, align: "end" },
      ),
    [setRowContext],
  );

  // Progressive rendering: mount the first 40 rows immediately and expand on
  // scroll (or click) so switching tabs doesn't commit thousands of DOM nodes.
  const resetKey = `${kindFilter}\0${project}\0${tagFilter}\0${archived ? 1 : 0}\0${searched}\0${grouping}\0${sort.key}:${sort.descending ? 1 : 0}\0${leadingGroup?.id ?? ""}`;
  const [paging, setPaging] = useState({ resetKey, count: INITIAL_VISIBLE });
  const visibleCount = paging.resetKey === resetKey ? paging.count : INITIAL_VISIBLE;
  const showMore = useCallback(() => {
    setPaging((current) => ({
      resetKey,
      count: (current.resetKey === resetKey ? current.count : INITIAL_VISIBLE) + VISIBLE_STEP,
    }));
  }, [resetKey]);

  let remaining = 0;
  const visibleGroups: { group: NonNullable<typeof groups>[number]; open: boolean; items: CollectionItem[] }[] = [];
  if (groups) {
    let budget = visibleCount;
    for (const group of groups) {
      const open = !collapsed.has(group.id);
      if (!open) {
        if (remaining === 0) visibleGroups.push({ group, open: false, items: [] });
        continue;
      }
      if (budget <= 0) {
        remaining += group.items.length;
        continue;
      }
      const slice = group.items.slice(0, budget);
      budget -= slice.length;
      remaining += group.items.length - slice.length;
      visibleGroups.push({ group, open: true, items: slice });
    }
  } else {
    remaining = Math.max(0, shown.length - visibleCount);
  }
  const visibleFlat = groups ? null : shown.slice(0, visibleCount);

  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (remaining <= 0 || typeof IntersectionObserver === "undefined") return;
    const node = sentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) showMore();
      },
      { rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [remaining, showMore]);

  const header = (label: string, key: SortKey | null, className?: string) => {
    const active = key !== null && sort.key === key;
    return (
      <span role="columnheader" aria-sort={active ? (sort.descending ? "descending" : "ascending") : undefined} className={className}>
        {key ? (
          <button
            type="button"
            className={cn("inline-flex items-center gap-1 hover:text-foreground", active && "text-foreground")}
            onClick={() => setSort(nextSort(sort, key))}
          >
            {label}
            {active ? <Icon name={sort.descending ? "ArrowDown" : "ArrowUp"} className="size-3" /> : null}
          </button>
        ) : (
          label
        )}
      </span>
    );
  };

  const emptyKinds = activeKind ? [activeKind] : kinds;
  const noItemsAtAll = items !== null && !(items ?? []).some((item) => !item.archived);
  const displayMenu = (
    <CollectionDisplayMenu
      grouping={grouping}
      groupable={groupable}
      setGroupBy={setGroupBy}
      sort={sort}
      setSort={setSort}
      single={single}
      columns={columns}
    />
  );

  const openMenuKey = rowContext?.align === "end" ? itemKey(rowContext.item) : null;
  const renderRow = (item: CollectionItem, group: string) => {
    const key = itemKey(item);
    return (
      <CollectionRow
        key={rowKey(item, group)}
        item={item}
        kind={kindOf(item)}
        checked={selected.has(key)}
        selecting={chosen.length > 0}
        reason={selectionLabel(item)}
        parent={parentLine(item)}
        searched={searched}
        snippet={searched.trim() ? contentMatches.get(key) : null}
        gridColumns={gridColumns}
        gridTemplate={gridTemplate}
        showKind={showKind}
        showProject={showProject}
        showTags={showTags}
        tagging={tagging}
        tagById={tagById}
        columns={columns}
        kindLabel={kindLabel(item)}
        projectLabel={projectLabel(item)}
        menuOpen={openMenuKey === key}
        onPickTag={pickTag}
        onOpen={handlers.onOpen}
        onToggle={toggle}
        onContextMenu={handleContextMenu}
        onOpenMenu={handleOpenMenu}
      />
    );
  };

  const hasRail = filter !== undefined && filter.rail !== undefined;
  return (
    <PageColumn className={cn("pt-6", filter && "max-w-6xl")}>
      <StudioBar>
        <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center">
          <BarCrumb current>{title}</BarCrumb>
        </nav>
        <div className="flex shrink-0 items-center gap-0.5">
          {/* A host with its own filter row keeps sort and group there, by the count. */}
          {filter ? null : displayMenu}
          {headerActions}
        </div>
      </StudioBar>
      {splitAnchor}
      {rowContext ? (
        <DropdownMenu key={`${itemKey(rowContext.item)}:${rowContext.x},${rowContext.y}`} open modal={false} onOpenChange={(open) => !open && setRowContext(null)}>
          <DropdownMenuTrigger asChild>
            <span aria-hidden className="pointer-events-none fixed size-px" style={{ left: rowContext.x, top: rowContext.y }} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align={rowContext.align ?? "start"}
            sideOffset={rowContext.align === "end" ? 4 : 0}
            className="w-56"
            aria-label={`${untitled(rowContext.item.title)} options`}
            onClick={(event) => event.stopPropagation()}
          >
            {rowMenuItems(rowContext.item)}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      <div className="flex items-center gap-2">
        {filter ? (
          <div className="min-w-0 flex-1">{filter.bar}</div>
        ) : (
          <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-background px-3 text-sm focus-within:border-foreground/30 @3xl/page:max-w-sm">
            <Icon name="Search" className="size-4 shrink-0 text-muted-foreground" />
            <input
              aria-label={`Search ${title.toLowerCase()}`}
              placeholder="Search"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={searchEscape(query, () => setQuery(""), { whenEmpty: "blur" })}
            />
            {query ? (
              <button type="button" aria-label="Clear search" className="text-muted-foreground hover:text-foreground" onClick={() => setQuery("")}>
                <Icon name="X" className="size-3.5" />
              </button>
            ) : null}
          </label>
        )}
      </div>

      {notice ? <div className="mt-4">{notice}</div> : null}

      <div className={cn(hasRail && "flex items-start gap-8")}>
        {hasRail ? <aside aria-label="Filters" className="sticky top-0 w-52 shrink-0 pt-4 @max-4xl/page:hidden">{filter.rail}</aside> : null}
        <div className={cn(hasRail && "min-w-0 flex-1")}>
          <div
            role="toolbar"
            aria-label={chosen.length ? "Selected items" : "Filters"}
            className="sticky top-0 z-10 -mx-2 mt-4 flex min-h-11 flex-wrap items-center gap-1.5 bg-background px-2 py-1.5 @max-3xl/page:-mx-4 @max-3xl/page:flex-nowrap @max-3xl/page:overflow-x-auto @max-3xl/page:px-4"
          >
            {chosen.length ? (
              <CollectionBulkBar
                chosen={chosen}
                chosenKind={chosenKind}
                kindOf={kindOf}
                projects={projects}
                tagging={tagging}
                tags={tags ?? []}
                archived={archived}
                allArchivable={allArchivable}
                working={working}
                confirmDelete={confirmDelete}
                setConfirmDelete={setConfirmDelete}
                handlers={handlers}
                onAct={act}
                onMove={move}
                onTag={tag}
                onCreateTag={createTag}
                onArchive={archive}
                onRemove={remove}
                onClear={clear}
              />
            ) : filter ? (
              <>
                {filter.toolbar}
                <span className="ml-auto flex shrink-0 items-center gap-1 pl-2">
                  {items !== null && shown.length ? <span className="text-xs text-muted-foreground">{plural(shown.length, "item")}</span> : null}
                  {displayMenu}
                </span>
              </>
            ) : (
              <CollectionFilterBar
                kinds={kinds}
                kindFilter={kindFilter}
                onKindChange={onKindChange}
                projects={projects}
                project={project}
                setProject={setProject}
                tagging={tagging}
                tags={tags ?? []}
                tagFilter={tagFilter}
                setTagFilter={setTagFilter}
                activeTag={activeTag}
                renaming={renaming}
                setRenaming={setRenaming}
                canArchive={canArchive}
                archived={archived}
                setArchived={setArchived}
                shownCount={shown.length}
                loaded={items !== null}
                handlers={handlers}
                run={run}
              />
            )}
          </div>

          <div className="@container/list mt-3">
            {!filter ? <ContentSearchStatus {...search} className="px-2" /> : null}
            {error ? <p className="py-2 text-sm text-destructive">{error}</p> : null}
            {items === null && !error ? <p className="py-2 text-sm text-muted-foreground">Loading…</p> : null}
            {filter && items !== null && !shown.length ? (
              <p className="py-16 text-center text-sm text-muted-foreground">{filter.empty}</p>
            ) : items !== null && noItemsAtAll && !archived ? (
              <EmptyState
                icon={emptyKinds.length === 1 ? emptyKinds[0]!.icon : "Layers"}
                title={`No ${(activeKind?.plural ?? (kinds.length === 1 ? kinds[0]!.plural : "items")).toLowerCase()} yet`}
                actions={<CollectionNewButton createItems={createItems} newProject={newProject} />}
              />
            ) : items !== null && !shown.length ? (
              <p className="py-16 text-center text-sm text-muted-foreground">
                {archived
                  ? "Nothing archived yet"
                  : query.trim()
                    ? search.loading
                      ? ""
                      : `No ${(activeKind?.plural ?? "items").toLowerCase()} match “${query.trim()}”`
                    : tagging && activeTag
                      ? `No ${(activeKind?.plural ?? "items").toLowerCase()} tagged ${activeTag.name}`
                      : tagging && tagFilter === UNTAGGED
                        ? `No untagged ${(activeKind?.plural ?? "items").toLowerCase()}`
                        : `No ${(activeKind?.plural ?? "items").toLowerCase()} yet`}
              </p>
            ) : null}

            {shown.length ? (
              <div role="grid" aria-label={title} aria-multiselectable className="text-sm">
                <div
                  role="row"
                  className={cn("grid gap-3 border-b border-border px-2 pb-2 text-xs text-muted-foreground @max-xl/list:hidden", gridColumns)}
                  style={gridTemplate}
                >
                  <span className="flex items-center gap-3">
                    <span role="columnheader" className="flex w-8 shrink-0 justify-center">
                      <Checkbox
                        checked={allChecked ? true : chosen.length ? "mixed" : false}
                        label={allChecked ? "Deselect all" : "Select all"}
                        disabled={!selectableKeys.length}
                        onToggle={() => setSelected(allChecked ? new Set() : new Set(selectableKeys))}
                      />
                    </span>
                    {header("Name", "title")}
                  </span>
                  {showKind ? header("Kind", "kind", "@max-3xl/list:hidden") : null}
                  {showProject ? header("Project", "project") : null}
                  {showTags ? header("Tags", null, "@max-3xl/list:hidden") : null}
                  {columns.map((column) => header(column.label, `fact:${column.id}`, "text-right"))}
                  {header("Last activity", "updatedAt")}
                </div>
                {groups
                  ? visibleGroups.map(({ group, open, items: groupItemsSlice }) => (
                      <div key={`group:${group.id}`} role="rowgroup" aria-label={group.label}>
                        <CollectionGroupHeader
                          id={group.id}
                          label={group.label}
                          count={group.items.length}
                          open={open}
                          leadingGroup={leadingGroup}
                          grouping={grouping}
                          kinds={kinds}
                          tagById={tagById}
                          onToggle={() =>
                            setCollapsed((previous) => {
                              const next = new Set(previous);
                              if (!next.delete(group.id)) next.add(group.id);
                              return next;
                            })
                          }
                        />
                        {open ? groupItemsSlice.map((item) => renderRow(item, group.id)) : null}
                      </div>
                    ))
                  : visibleFlat!.map((item) => renderRow(item, ""))}
              </div>
            ) : null}
            {remaining > 0 ? (
              <div ref={sentinelRef} className="flex justify-center py-3">
                <button
                  type="button"
                  className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                  onClick={showMore}
                >
                  Show more ({remaining} remaining)
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </PageColumn>
  );
}
