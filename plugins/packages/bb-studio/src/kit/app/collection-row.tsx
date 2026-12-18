import { memo, type CSSProperties } from "react";
import { plural, relativeTime, untitled } from "../format";
import { Icon } from "../ui/icon";
import { cn } from "../ui/utils";
import { Badge, Checkbox, Highlight, ItemTile, THUMBNAIL } from "./pieces";
import { itemKey, type CollectionItem, type CollectionKind, type GroupBy } from "./selection";
import { TagChips, TagDot, type CollectionTag } from "./tags";
import { STUDIO_ITEM_CLICKS_OFF, studioItemProps } from "./studio-item";
import type { LeadingGroup } from "./collection-types";

const REVEAL_CLASS =
  "rounded-md p-1 text-muted-foreground opacity-0 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 data-[state=open]:opacity-100";

export function CollectionGroupHeader({
  id,
  label,
  count,
  open,
  leadingGroup,
  grouping,
  kinds,
  tagById,
  onToggle,
}: {
  id: string;
  label: string;
  count: number;
  open: boolean;
  leadingGroup: LeadingGroup | null;
  grouping: GroupBy;
  kinds: readonly CollectionKind[];
  tagById: ReadonlyMap<string, CollectionTag>;
  onToggle: () => void;
}) {
  const glyph =
    leadingGroup && id === leadingGroup.id ? (
      <Icon name="MessageSquare" className="size-3.5" />
    ) : grouping === "none" ? null : grouping === "thread" ? (
      <Icon name="MessageSquare" className={cn("size-3.5", !id && "opacity-50")} />
    ) : grouping === "kind" ? (
      <Icon name={kinds.find((kind) => kind.id === id)?.icon ?? "File"} className="size-3.5" />
    ) : grouping === "tag" ? (
      tagById.get(id) ? <TagDot color={tagById.get(id)!.color} /> : null
    ) : (
      <Icon name={id ? "Folder" : "Globe"} className="size-3.5" />
    );

  return (
    <div role="row" className="mt-2 border-b border-border/60">
      <button
        type="button"
        role="gridcell"
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground"
        onClick={onToggle}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3.5" />
        <span className="flex w-4 justify-center">{glyph}</span>
        <span className="truncate text-foreground">{label}</span>
        <span className="shrink-0 tabular-nums">· {plural(count, "item")}</span>
      </button>
    </div>
  );
}

export const CollectionRow = memo(function CollectionRow({
  item,
  kind,
  checked,
  selecting,
  reason,
  parent,
  searched,
  snippet,
  gridColumns,
  gridTemplate,
  showKind,
  showProject,
  showTags,
  tagging,
  tagById,
  columns,
  kindLabel,
  projectLabel,
  menuOpen,
  onPickTag,
  onOpen,
  onToggle,
  onContextMenu,
  onOpenMenu,
}: {
  item: CollectionItem;
  kind: CollectionKind | undefined;
  checked: boolean;
  selecting: boolean;
  reason: string | undefined;
  parent: string | null;
  searched: string;
  snippet: string | null | undefined;
  gridColumns: string;
  gridTemplate: CSSProperties;
  showKind: boolean;
  showProject: boolean;
  showTags: boolean;
  tagging: boolean;
  tagById: ReadonlyMap<string, CollectionTag>;
  columns: readonly { id: string; label: string }[];
  kindLabel: string;
  projectLabel: string;
  menuOpen: boolean;
  onPickTag: (tag: CollectionTag) => void;
  onOpen: (item: CollectionItem) => void;
  onToggle: (item: CollectionItem, range: boolean) => void;
  onContextMenu: (item: CollectionItem, x: number, y: number) => void;
  onOpenMenu: (item: CollectionItem, x: number, y: number) => void;
}) {
  const subtitle = [showKind ? kindLabel : null, showProject ? projectLabel : null].filter(Boolean).join(" · ");
  const text = searched.trim();
  const previewNode = !snippet && !item.preview ? null : (
    <div className="truncate text-xs text-muted-foreground" data-snippet={snippet ? "" : undefined}>
      {snippet ? <Highlight text={snippet} query={text} /> : item.preview}
    </div>
  );

  return (
    <div
      role="row"
      tabIndex={0}
      aria-label={untitled(item.title)}
      aria-selected={checked}
      data-state={checked ? "selected" : undefined}
      className={cn(
        "group/row grid cursor-pointer items-center gap-3 rounded-md px-2 py-2 hover:bg-state-hover data-[state=selected]:bg-state-active @max-xl/list:!grid-cols-[minmax(0,1fr)_auto] @max-xl/list:py-2.5",
        gridColumns,
      )}
      style={gridTemplate}
      draggable={!selecting}
      {...studioItemProps({ href: item.href, title: untitled(item.title), icon: kind?.icon })}
      {...(selecting ? { [STUDIO_ITEM_CLICKS_OFF]: "" } : {})}
      onContextMenu={(event) => {
        if (event.shiftKey) return;
        event.preventDefault();
        onContextMenu(item, event.clientX, event.clientY);
      }}
      onClick={(event) => (selecting && reason === undefined ? onToggle(item, event.shiftKey) : onOpen(item))}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter") onOpen(item);
        if (event.key === " ") {
          event.preventDefault();
          if (reason === undefined) onToggle(item, event.shiftKey);
        }
      }}
    >
      <div role="gridcell" className="flex min-w-0 items-center gap-3">
        {/* The checkbox sits on the avatar: it shows on hover, focus, or while selecting. */}
        <span className="group/pick relative flex size-8 shrink-0 items-center justify-center" {...{ [STUDIO_ITEM_CLICKS_OFF]: "" }}>
          <span className={cn("flex", checked || selecting ? "invisible" : "group-hover/row:invisible group-focus-within/pick:invisible")}>
            {item.thumbnailUrl ? (
              <span className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-background">
                <img src={item.thumbnailUrl} alt="" loading="lazy" className={THUMBNAIL} />
              </span>
            ) : (
              <ItemTile icon={item.icon} kindIcon={kind?.icon ?? "File"} />
            )}
          </span>
          <Checkbox
            checked={checked}
            label={`Select ${untitled(item.title)}`}
            disabled={reason !== undefined}
            title={reason}
            onToggle={(event) => onToggle(item, event.shiftKey)}
            className={cn("absolute", !checked && !selecting && "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100")}
          />
        </span>
        <div className="min-w-0">
          <div className={cn("flex min-w-0 items-center gap-1.5 font-medium", !item.title && "text-muted-foreground")}>
            <span className="truncate">{untitled(item.title)}</span>
            {item.starredAt != null ? (
              <span role="img" aria-label="Starred" title="Starred" data-testid="collection-starred" className="flex shrink-0">
                <Icon name="Star" className="size-3 fill-current text-amber-500" />
              </span>
            ) : null}
            {item.badge ? <Badge label={item.badge.label} tone={item.badge.tone} /> : null}
            {tagging ? (
              <span className={cn("contents", showTags && "@3xl/list:hidden")}>
                <TagChips ids={item.tags} tags={tagById} onPick={onPickTag} />
              </span>
            ) : null}
          </div>
          {parent ? <div className="truncate text-xs text-muted-foreground">{parent}</div> : null}
          {!parent ? previewNode : null}
          {subtitle ? <div className="truncate text-xs text-muted-foreground @xl/list:hidden">{subtitle}</div> : null}
        </div>
      </div>
      {showKind ? (
        <div role="gridcell" className="flex min-w-0 items-center gap-1.5 text-muted-foreground @max-3xl/list:hidden">
          <Icon name={kind?.icon ?? "File"} className="size-3.5 shrink-0" />
          <span className="truncate">{kindLabel}</span>
        </div>
      ) : null}
      {showProject ? (
        <div role="gridcell" className="truncate text-muted-foreground @max-xl/list:hidden">
          {projectLabel}
        </div>
      ) : null}
      {showTags ? (
        <div role="gridcell" className="flex min-w-0 items-center gap-1 overflow-hidden @max-3xl/list:hidden">
          <TagChips ids={item.tags} tags={tagById} max={item.tags && item.tags.length > 2 ? 1 : 2} onPick={onPickTag} />
        </div>
      ) : null}
      {columns.map((column) => (
        <div key={column.id} role="gridcell" className="truncate text-right tabular-nums text-muted-foreground @max-xl/list:hidden">
          {item.facts.find((fact) => fact.id === column.id)?.value ?? "—"}
        </div>
      ))}
      <div role="gridcell" className="flex min-w-0 items-center justify-between gap-2 text-muted-foreground @max-xl/list:justify-end">
        <span className="truncate @max-xl/list:text-xs" title={new Date(item.updatedAt).toLocaleString()}>
          {relativeTime(item.updatedAt)}
        </span>
        <button
          type="button"
          aria-label="Actions"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          data-state={menuOpen ? "open" : undefined}
          className={REVEAL_CLASS}
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenMenu(item, rect.right, rect.bottom);
          }}
        >
          <Icon name="MoreHorizontal" className="size-4" />
        </button>
      </div>
    </div>
  );
});

export function rowKey(item: CollectionItem, group: string): string {
  return `${group}:${itemKey(item)}`;
}
