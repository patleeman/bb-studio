import { Fragment, type ReactNode } from "react";
import type { StudioAction } from "../contract";
import { plural, untitled } from "../format";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Icon } from "../ui/icon";
import { cn } from "../ui/utils";
import {
  DANGER_BUTTON,
  GHOST_BUTTON,
  ICON_BUTTON,
  OUTLINE_BUTTON,
  PILL,
  PRIMARY_BUTTON,
  projectName,
  type Project,
} from "./pieces";
import {
  GROUP_BYS,
  nextSort,
  type CollectionItem,
  type CollectionKind,
  type GroupBy,
  type Sort,
  type SortKey,
} from "./selection";
import { TagDot, TagMenuItems, TagNameInput, type CollectionTag } from "./tags";
import { CopyReferenceMenuItem } from "./item-menu";
import { OpenInWindowMenuItem } from "./item-window";
import { MoveToItems, MoveToSubmenu } from "./move-to";
import type { OpenPlace, OpenTarget } from "./move";
import {
  ALL,
  GLOBAL,
  GROUP_LABELS,
  UNTAGGED,
  type CollectionHandlers,
  type CreateMenuItem,
} from "./collection-types";

export function CollectionTagMenu({
  tags,
  targets,
  onTag,
  onCreateTag,
}: {
  tags: readonly CollectionTag[];
  targets: CollectionItem[];
  onTag: (targets: CollectionItem[], add: string[], remove: string[]) => void;
  onCreateTag: (targets: CollectionItem[], name: string) => void;
}) {
  const state = (candidate: CollectionTag) => {
    const count = targets.filter((item) => item.tags?.includes(candidate.id)).length;
    return count === 0 ? false : count === targets.length ? true : ("mixed" as const);
  };
  return (
    <TagMenuItems
      tags={tags}
      state={state}
      onToggle={(candidate, add) => onTag(targets, add ? [candidate.id] : [], add ? [] : [candidate.id])}
      onCreate={(name) => onCreateTag(targets, name)}
    />
  );
}

export function CollectionNewButton({
  createItems,
  newProject,
}: {
  createItems?: readonly CreateMenuItem[];
  newProject: string | null;
}) {
  if (!createItems?.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={PRIMARY_BUTTON}>
          <Icon name="Plus" /> New <Icon name="ChevronDown" className="-mr-1 opacity-70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        {createItems.map((item) => (
          <Fragment key={item.id}>
            {item.separated ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem onSelect={() => item.onSelect(newProject)}>
              <Icon name={item.icon} className="size-4" /> {item.label}
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function CollectionDisplayMenu({
  grouping,
  groupable,
  setGroupBy,
  sort,
  setSort,
  single,
  columns,
}: {
  grouping: GroupBy;
  groupable: (by: GroupBy) => boolean;
  setGroupBy: (by: GroupBy) => void;
  sort: Sort;
  setSort: (sort: Sort) => void;
  single: CollectionKind | null;
  columns: readonly { id: string; label: string }[];
}) {
  const sortChoices: { key: SortKey; label: string }[] = [
    { key: "title", label: "Name" },
    ...(single ? [] : [{ key: "kind" as const, label: "Kind" }]),
    { key: "project", label: "Project" },
    ...columns.map((column) => ({ key: `fact:${column.id}` as const, label: column.label })),
    { key: "createdAt", label: "Created" },
    { key: "updatedAt", label: "Last activity" },
  ];
  const textSort = sort.key === "title" || sort.key === "kind" || sort.key === "project";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Display"
          title={grouping === "none" ? "Sort and group" : `Grouped by ${GROUP_LABELS[grouping].toLowerCase()}`}
          aria-pressed={grouping !== "none"}
          className={ICON_BUTTON}
        >
          <Icon name="SlidersHorizontal" className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Group by</DropdownMenuLabel>
        {GROUP_BYS.filter(groupable).map((by) => (
          <DropdownMenuItem key={by} onSelect={() => setGroupBy(by)}>
            {GROUP_LABELS[by]}
            {grouping === by ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Sort by</DropdownMenuLabel>
        {sortChoices.map((choice) => (
          <DropdownMenuItem key={choice.key} onSelect={() => sort.key !== choice.key && setSort(nextSort(sort, choice.key))}>
            {choice.label}
            {sort.key === choice.key ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {[false, true].map((descending) => (
          <DropdownMenuItem key={String(descending)} onSelect={() => setSort({ key: sort.key, descending })}>
            <Icon name={descending ? "ArrowDown" : "ArrowUp"} className="size-4" />
            {textSort
              ? descending
                ? "Z to A"
                : "A to Z"
              : descending
                ? sort.key.startsWith("fact:")
                  ? "Largest first"
                  : "Newest first"
                : sort.key.startsWith("fact:")
                  ? "Smallest first"
                  : "Oldest first"}
            {sort.descending === descending ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface RowMenuProps {
  item: CollectionItem;
  kind: CollectionKind | undefined;
  projects: readonly Project[];
  tagging: boolean;
  tags: readonly CollectionTag[];
  handlers: CollectionHandlers;
  openTarget: (target: OpenTarget, place: OpenPlace) => void;
  onAct: (kind: CollectionKind, action: StudioAction, targets: CollectionItem[]) => void;
  onMove: (targets: CollectionItem[], projectId: string | null) => void;
  onTag: (targets: CollectionItem[], add: string[], remove: string[]) => void;
  onCreateTag: (targets: CollectionItem[], name: string) => void;
  onArchive: (targets: CollectionItem[], value: boolean) => void;
  onRemove: (targets: CollectionItem[]) => void;
}

export function CollectionRowMenuItems({
  item,
  kind,
  projects,
  tagging,
  tags,
  handlers,
  openTarget,
  onAct,
  onMove,
  onTag,
  onCreateTag,
  onArchive,
  onRemove,
}: RowMenuProps) {
  const itemTarget = { kind: "path" as const, path: item.href, title: untitled(item.title), icon: kind?.icon };
  return (
    <>
      <DropdownMenuItem onSelect={() => handlers.onOpen(item)}>
        <Icon name="ArrowUpRight" className="size-4" /> Open
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => openTarget(itemTarget, "split")}>
        <Icon name="Columns2" className="size-4" /> Open in split
      </DropdownMenuItem>
      <OpenInWindowMenuItem href={item.href} title={untitled(item.title)} />
      <DropdownMenuItem onSelect={() => handlers.onNewThread([item])}>
        <Icon name="MessageSquarePlus" className="size-4" /> New thread with this
      </DropdownMenuItem>
      {item.href ? (
        <CopyReferenceMenuItem item={{ href: item.href, title: untitled(item.title), ...(item.icon ? { icon: item.icon } : {}) }} />
      ) : null}
      {handlers.onStar ? (
        <DropdownMenuItem onSelect={() => void handlers.onStar!([item], item.starredAt == null)}>
          <Icon name="Star" className={cn("size-4", item.starredAt != null && "fill-current text-amber-500")} />{" "}
          {item.starredAt != null ? "Unstar" : "Star"}
        </DropdownMenuItem>
      ) : null}
      {handlers.onDuplicate && kind?.capabilities?.duplicate ? (
        <DropdownMenuItem onSelect={() => void handlers.onDuplicate!(item)}>
          <Icon name="Copy" className="size-4" /> Duplicate
        </DropdownMenuItem>
      ) : null}
      {handlers.onSetTemplate && kind?.capabilities?.templates ? (
        <DropdownMenuItem onSelect={() => void handlers.onSetTemplate!(item, !item.template)}>
          <Icon name="Star" className="size-4" /> {item.template ? "Remove template" : "Save as template"}
        </DropdownMenuItem>
      ) : null}
      {handlers.onExport && kind?.capabilities?.export ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <Icon name="Download" className="size-4" /> Export
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {(handlers.exportFormats?.(item) ?? []).map(({ format, label }) => (
              <DropdownMenuItem key={format} onSelect={() => void handlers.onExport!(item, format)}>
                {label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}
      {kind?.actions.map((action) => (
        <DropdownMenuItem key={action.id} onSelect={() => onAct(kind, action, [item])}>
          <Icon name={action.icon} className="size-4" /> {action.label.replace("{count}", "1")}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      {(kind?.capabilities?.move ?? true) ? (
        <MoveToSubmenu items={[item]} projects={projects} projectId={item.projectId ?? null} onProject={(projectId) => onMove([item], projectId)} />
      ) : null}
      {tagging ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <Icon name="studio/tag" fallback="Pin" className="size-4" /> Tags
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-56 overflow-auto">
            <CollectionTagMenu tags={tags} targets={[item]} onTag={onTag} onCreateTag={onCreateTag} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}
      {(kind?.capabilities?.archive ?? kind?.canArchive) ? (
        <DropdownMenuItem onSelect={() => onArchive([item], !item.archived)}>
          <Icon name={item.archived ? "ArchiveRestore" : "Archive"} className="size-4" />{" "}
          {item.archived ? "Restore from archive" : "Archive"}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuSeparator />
      {(kind?.capabilities?.delete ?? true) ? (
        <DropdownMenuItem
          className="text-destructive focus:bg-destructive/15 focus:text-destructive"
          onSelect={() => {
            if (!window.confirm(`Delete "${untitled(item.title)}"? This can't be undone.`)) return;
            onRemove([item]);
          }}
        >
          <Icon name="Trash2" className="size-4" /> Delete
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

export function CollectionBulkBar({
  chosen,
  chosenKind,
  kindOf,
  projects,
  tagging,
  tags,
  archived,
  allArchivable,
  working,
  confirmDelete,
  setConfirmDelete,
  handlers,
  onAct,
  onMove,
  onTag,
  onCreateTag,
  onArchive,
  onRemove,
  onClear,
}: {
  chosen: CollectionItem[];
  chosenKind: CollectionKind | undefined;
  kindOf: (item: CollectionItem) => CollectionKind | undefined;
  projects: readonly Project[];
  tagging: boolean;
  tags: readonly CollectionTag[];
  archived: boolean;
  allArchivable: boolean;
  working: boolean;
  confirmDelete: boolean;
  setConfirmDelete: (value: boolean) => void;
  handlers: CollectionHandlers;
  onAct: (kind: CollectionKind, action: StudioAction, targets: CollectionItem[]) => void;
  onMove: (targets: CollectionItem[], projectId: string | null) => void;
  onTag: (targets: CollectionItem[], add: string[], remove: string[]) => void;
  onCreateTag: (targets: CollectionItem[], name: string) => void;
  onArchive: (targets: CollectionItem[], value: boolean) => void;
  onRemove: (targets: CollectionItem[]) => void;
  onClear: () => void;
}) {
  return (
    <>
      <span className="mr-1 shrink-0 text-sm font-medium">{chosen.length} selected</span>
      <button type="button" className={OUTLINE_BUTTON} disabled={working} onClick={() => handlers.onNewThread(chosen)}>
        <Icon name="MessageSquarePlus" /> New thread
      </button>
      {chosenKind?.actions.map((action) => (
        <button key={action.id} type="button" className={OUTLINE_BUTTON} disabled={working} onClick={() => onAct(chosenKind, action, chosen)}>
          <Icon name={action.icon} /> {action.label.replace("{count}", String(chosen.length))}
        </button>
      ))}
      {handlers.onExportBulk && chosen.length > 1 && chosen.every((item) => kindOf(item)?.capabilities?.export) ? (
        <button type="button" className={OUTLINE_BUTTON} disabled={working} onClick={() => void handlers.onExportBulk!(chosen)}>
          <Icon name="Download" /> Export ZIP
        </button>
      ) : null}
      {chosen.every((item) => kindOf(item)?.capabilities?.move ?? true) ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={OUTLINE_BUTTON} disabled={working}>
              <Icon name="MoveTo" /> Move <Icon name="ChevronDown" className="-mr-1 opacity-70" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-96 w-60 overflow-auto">
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Move {plural(chosen.length, "item")} to</DropdownMenuLabel>
            <MoveToItems items={chosen} projects={projects} onProject={(projectId) => onMove(chosen, projectId)} onMoved={onClear} />
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {tagging ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={OUTLINE_BUTTON} disabled={working}>
              <Icon name="studio/tag" fallback="Pin" className="size-4" /> Tag <Icon name="ChevronDown" className="-mr-1 opacity-70" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-auto">
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Tag {plural(chosen.length, "item")}</DropdownMenuLabel>
            <CollectionTagMenu tags={tags} targets={chosen} onTag={onTag} onCreateTag={onCreateTag} />
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {allArchivable ? (
        <button type="button" className={OUTLINE_BUTTON} disabled={working} onClick={() => onArchive(chosen, !archived)}>
          <Icon name={archived ? "ArchiveRestore" : "Archive"} /> {archived ? "Restore" : "Archive"}
        </button>
      ) : null}
      {chosen.every((item) => kindOf(item)?.capabilities?.delete ?? true) ? (
        <button
          type="button"
          className={confirmDelete ? DANGER_BUTTON : OUTLINE_BUTTON}
          disabled={working}
          onBlur={() => setConfirmDelete(false)}
          onClick={() => (confirmDelete ? onRemove(chosen) : setConfirmDelete(true))}
        >
          <Icon name="Trash2" /> {confirmDelete ? `Delete ${chosen.length} for good` : "Delete"}
        </button>
      ) : null}
      <button type="button" className={cn(GHOST_BUTTON, "ml-auto")} onClick={onClear}>
        Clear
      </button>
    </>
  );
}

export function CollectionFilterBar({
  kinds,
  kindFilter,
  onKindChange,
  projects,
  project,
  setProject,
  tagging,
  tags,
  tagFilter,
  setTagFilter,
  activeTag,
  renaming,
  setRenaming,
  canArchive,
  archived,
  setArchived,
  shownCount,
  loaded,
  handlers,
  run,
}: {
  kinds: readonly CollectionKind[];
  kindFilter: string;
  onKindChange: (kind: string) => void;
  projects: readonly Project[];
  project: string;
  setProject: (value: string) => void;
  tagging: boolean;
  tags: readonly CollectionTag[];
  tagFilter: string;
  setTagFilter: (value: string) => void;
  activeTag: CollectionTag | null;
  renaming: boolean;
  setRenaming: (value: boolean) => void;
  canArchive: boolean;
  archived: boolean;
  setArchived: (value: boolean) => void;
  shownCount: number;
  loaded: boolean;
  handlers: CollectionHandlers;
  run: (work: () => Promise<unknown>) => void;
}): ReactNode {
  const currentProject = project === ALL ? undefined : project === GLOBAL ? null : project;
  return (
    <>
      {kinds.length > 1 ? (
        <>
          <button type="button" aria-pressed={kindFilter === ALL} className={PILL} onClick={() => onKindChange(ALL)}>
            All
          </button>
          {kinds.map((kind) => (
            <button
              key={`${kind.pluginId}:${kind.id}`}
              type="button"
              aria-pressed={kindFilter === kind.id}
              className={PILL}
              onClick={() => onKindChange(kind.id)}
            >
              {kind.plural}
            </button>
          ))}
          <span className="mx-1 h-4 w-px shrink-0 bg-border" />
        </>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Filter by project"
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-3 text-sm text-muted-foreground hover:bg-state-hover hover:text-foreground data-[state=open]:bg-state-active"
          >
            <Icon name="Folder" className="size-3.5" />
            <span className="max-w-40 truncate">{project === ALL ? "All projects" : project === GLOBAL ? "Global" : projectName(projects, project)}</span>
            <Icon name="ChevronDown" className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-auto">
          <DropdownMenuItem onSelect={() => setProject(ALL)}>
            All projects
            {project === ALL ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setProject(GLOBAL)}>
            Global
            {currentProject === null ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
          </DropdownMenuItem>
          {projects.length ? <DropdownMenuSeparator /> : null}
          {projects.map((candidate) => (
            <DropdownMenuItem key={candidate.id} onSelect={() => setProject(candidate.id)}>
              <span className="truncate">{candidate.name}</span>
              {candidate.id === currentProject ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {tagging ? (
        <DropdownMenu onOpenChange={(open) => !open && setRenaming(false)}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Filter by tag"
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-3 text-sm text-muted-foreground hover:bg-state-hover hover:text-foreground data-[state=open]:bg-state-active"
            >
              {activeTag ? <TagDot color={activeTag.color} /> : <Icon name="studio/tag" fallback="Pin" className="size-3.5" />}
              <span className="max-w-40 truncate">{activeTag ? activeTag.name : tagFilter === UNTAGGED ? "Untagged" : "All tags"}</span>
              <Icon name="ChevronDown" className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-96 w-56 overflow-auto">
            {renaming && activeTag ? (
              <TagNameInput
                placeholder="Tag name"
                initial={activeTag.name}
                onSubmit={(name) => {
                  setRenaming(false);
                  run(async () => handlers.onRenameTag?.(activeTag, name));
                }}
              />
            ) : (
              <>
                <DropdownMenuItem onSelect={() => setTagFilter(ALL)}>
                  All tags
                  {tagFilter === ALL ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setTagFilter(UNTAGGED)}>
                  Untagged
                  {tagFilter === UNTAGGED ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
                </DropdownMenuItem>
                {tags.length ? <DropdownMenuSeparator /> : null}
                {tags.map((candidate) => (
                  <DropdownMenuItem key={candidate.id} onSelect={() => setTagFilter(candidate.id)}>
                    <TagDot color={candidate.color} />
                    <span className="truncate">{candidate.name}</span>
                    {candidate.id === tagFilter ? <Icon name="Check" className="ml-auto size-3.5" /> : null}
                  </DropdownMenuItem>
                ))}
                {!tags.length ? (
                  <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">No tags</DropdownMenuLabel>
                ) : null}
                {activeTag ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={(event) => {
                        event.preventDefault();
                        setRenaming(true);
                      }}
                    >
                      <Icon name="Edit" className="size-4" /> Rename {activeTag.name}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-destructive focus:bg-destructive/15 focus:text-destructive"
                      onSelect={() => {
                        if (!window.confirm(`Delete the tag "${activeTag.name}"?`)) return;
                        run(async () => handlers.onDeleteTag?.(activeTag));
                      }}
                    >
                      <Icon name="Trash2" className="size-4" /> Delete {activeTag.name}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {canArchive ? (
        <button type="button" aria-pressed={archived} className={cn(PILL, "flex items-center gap-1.5")} onClick={() => setArchived(!archived)}>
          <Icon name="Archive" className="size-3.5" /> Archived
        </button>
      ) : null}
      {loaded && shownCount ? (
        <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">{plural(shownCount, "item")}</span>
      ) : null}
    </>
  );
}
