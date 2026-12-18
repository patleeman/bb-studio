import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { StudioAction } from "../contract";
import { errorMessage, untitled } from "../format";
import { projectName, type Project } from "./pieces";
import {
  DEFAULT_SORT,
  formatSort,
  GROUP_BYS,
  groupItems,
  itemKey,
  parseSort,
  sortItems,
  toggleSelection,
  type CollectionItem,
  type CollectionKind,
  type Group,
  type GroupBy,
  type Sort,
} from "./selection";
import type { CollectionTag } from "./tags";
import { useContentSearch } from "./use-content-search";
import {
  ALL,
  GLOBAL,
  NO_GROUP,
  UNTAGGED,
  copyLater,
  reportResults,
  useStoredState,
  type CollectionFilter,
  type CollectionHandlers,
  type LeadingGroup,
} from "./collection-types";

export interface CollectionStateInput {
  kinds: readonly CollectionKind[];
  items: readonly CollectionItem[] | null;
  projects: readonly Project[];
  defaultProjectId: string | null;
  storageKey: string;
  tags?: readonly CollectionTag[];
  kindFilter: string;
  isSelectable?: (item: CollectionItem) => true | string;
  handlers: CollectionHandlers;
  filter?: CollectionFilter;
  defaultGroupBy: GroupBy;
  leadingGroup: LeadingGroup | null;
}

export function useCollectionState({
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
}: CollectionStateInput) {
  const [query, setQuery] = useState("");
  const [project, setProject] = useStoredState<string>(`${storageKey}:project`, ALL);
  const [groupChoice, setGroupBy] = useStoredState<GroupBy>(`${storageKey}:groupBy`, defaultGroupBy, GROUP_BYS);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [tagFilter, setTagFilter] = useStoredState<string>(`${storageKey}:tag`, ALL);
  const [renaming, setRenaming] = useState(false);
  const [archivedFilter, setArchived] = useState(false);
  const archived = filter ? filter.archived : archivedFilter;
  const [sortText, setSortText] = useStoredState<string>(`${storageKey}:sort`, formatSort(DEFAULT_SORT));
  const sort = useMemo(() => parseSort(sortText), [sortText]);
  const setSort = useCallback((next: Sort) => setSortText(formatSort(next)), [setSortText]);
  const search = useContentSearch(query, filter ? undefined : handlers.onSearch);
  const ownMatches = search.matches;
  const contentMatches = filter ? filter.snippets : ownMatches;
  const searched = filter ? filter.text : query;
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [working, setWorking] = useState(false);
  const anchor = useRef<string | null>(null);
  // A right-clicked or Actions-button row's shared menu, at the pointer or button.
  const [rowContext, setRowContext] = useState<{ item: CollectionItem; x: number; y: number; align?: "start" | "end" } | null>(null);

  const kindById = useMemo(() => new Map(kinds.map((kind) => [`${kind.pluginId}:${kind.id}`, kind])), [kinds]);
  const kindOf = useCallback((item: CollectionItem) => kindById.get(`${item.pluginId}:${item.kind}`), [kindById]);
  const activeKind = kindFilter === ALL ? null : (kinds.find((kind) => kind.id === kindFilter) ?? null);
  const single = kinds.length === 1 ? kinds[0]! : activeKind;
  const canArchive = kinds.some((kind) => kind.capabilities?.archive ?? kind.canArchive);
  const projectLabel = useCallback((item: CollectionItem) => projectName(projects, item.projectId), [projects]);
  const kindLabel = useCallback((item: CollectionItem) => kindOf(item)?.label ?? item.kind, [kindOf]);

  // A project that no longer exists falls back to every project.
  useEffect(() => {
    if (project !== ALL && project !== GLOBAL && projects.length && !projects.some((candidate) => candidate.id === project)) setProject(ALL);
  }, [project, projects, setProject]);
  const tagging = tags !== undefined && handlers.onTag !== undefined;
  const tagById = useMemo(() => new Map((tags ?? []).map((tag) => [tag.id, tag])), [tags]);
  const activeTag = tagById.get(tagFilter) ?? null;
  // A deleted tag falls back to every item.
  useEffect(() => {
    if (tags && tagFilter !== ALL && tagFilter !== UNTAGGED && !tagById.has(tagFilter)) setTagFilter(ALL);
  }, [tags, tagById, tagFilter, setTagFilter]);
  // Sorting by a column the new filter doesn't show would be invisible.
  useEffect(() => {
    if (sort.key.startsWith("fact:") && !single?.columns.some((column) => `fact:${column.id}` === sort.key)) setSort(DEFAULT_SORT);
    if (sort.key === "kind" && single) setSort(DEFAULT_SORT);
  }, [single, sort.key, setSort]);

  const byKey = useMemo(() => new Map((items ?? []).map((item) => [itemKey(item), item])), [items]);
  const shown = useMemo(() => {
    if (filter?.order === "given") return [...(items ?? [])];
    if (filter) return sortItems(items ?? [], sort, { kindLabel, projectLabel });
    const text = query.trim().toLowerCase();
    const filtered = (items ?? []).filter(
      (item) =>
        item.archived === archived &&
        // All skips background kinds unless the user is searching.
        (kindFilter === ALL ? !!text || !kindOf(item)?.background : item.kind === kindFilter) &&
        (project === ALL ? true : project === GLOBAL ? !item.projectId : item.projectId === project) &&
        (!tagging || tagFilter === ALL || (tagFilter === UNTAGGED ? !item.tags?.length : !!item.tags?.includes(tagFilter))) &&
        (!text || untitled(item.title).toLowerCase().includes(text) || contentMatches.has(itemKey(item))),
    );
    return sortItems(filtered, sort, { kindLabel, projectLabel });
  }, [filter, items, archived, kindFilter, kindOf, project, tagging, tagFilter, query, contentMatches, sort, kindLabel, projectLabel]);

  // Grouping by something with one value, or that this collection lacks, is no grouping.
  const tagged = tagging && !!items?.some((item) => item.tags?.length);
  const threaded = !!items?.some((item) => item.thread !== undefined);
  const groupable = (by: GroupBy) =>
    by === "none" || by === "project" || (by === "kind" && !single) || (by === "tag" && tagged) || (by === "thread" && threaded);
  const grouping = filter?.order === "given" ? "none" : groupable(groupChoice) ? groupChoice : "none";
  const groupLabel = useCallback((id: string) => {
    if (grouping === "none") return id;
    if (!id) return NO_GROUP[grouping];
    if (grouping === "kind") return kinds.find((kind) => kind.id === id)?.plural ?? id;
    if (grouping === "project") return projectName(projects, id);
    if (grouping === "thread") return shown.find((item) => item.thread?.id === id)?.thread?.title || "Untitled thread";
    return tagById.get(id)?.name ?? "Tag";
  }, [grouping, kinds, projects, shown, tagById]);
  const groups = useMemo<Group[] | null>(() => {
    const lead = leadingGroup && filter?.order !== "given" ? shown.filter((item) => leadingGroup.keys.has(itemKey(item))) : [];
    if (lead.length) {
      const rest = shown.filter((item) => !leadingGroup!.keys.has(itemKey(item)));
      const restGroups = grouping === "none" ? (rest.length ? [{ id: "", label: "Other items", items: rest }] : []) : groupItems(rest, grouping, { label: groupLabel });
      return [{ id: leadingGroup!.id, label: leadingGroup!.label, items: lead }, ...restGroups];
    }
    if (grouping === "none") return null;
    return groupItems(shown, grouping, { label: groupLabel });
  }, [grouping, shown, groupLabel, leadingGroup, filter?.order]);
  // Rows in the order they show, for shift-click ranges.
  const ordered = useMemo(
    () => (groups ? [...new Map(groups.flatMap((group) => group.items).map((item) => [itemKey(item), item])).values()] : shown),
    [groups, shown],
  );

  const selectable = useCallback((item: CollectionItem) => (isSelectable ? isSelectable(item) : true), [isSelectable]);
  const selectableKeys = useMemo(() => ordered.filter((item) => selectable(item) === true).map(itemKey), [ordered, selectable]);
  const chosen = useMemo(() => shown.filter((item) => selected.has(itemKey(item)) && selectable(item) === true), [shown, selected, selectable]);
  // Forget picks that were deleted, filtered out, or became unpickable.
  useEffect(() => {
    setSelected((previous) => {
      const visible = new Set(selectableKeys);
      const next = new Set([...previous].filter((key) => visible.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [selectableKeys]);
  useEffect(() => setConfirmDelete(false), [selected]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setSelected(new Set());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const selectableKeysRef = useRef(selectableKeys);
  selectableKeysRef.current = selectableKeys;
  const toggle = useCallback((item: CollectionItem, range: boolean) => {
    const key = itemKey(item);
    setSelected((previous) => toggleSelection(previous, selectableKeysRef.current, key, { range, anchor: anchor.current }));
    anchor.current = key;
  }, []);
  const allChecked = chosen.length > 0 && chosen.length === selectableKeys.length;
  const clear = () => setSelected(new Set());

  const run = (work: () => Promise<unknown>) => {
    setWorking(true);
    void work()
      .catch((cause: unknown) => toast.error(errorMessage(cause)))
      .finally(() => setWorking(false));
  };
  const move = (targets: CollectionItem[], projectId: string | null) =>
    run(async () => reportResults(await handlers.onMove(targets, projectId), "Moved"));
  const archive = (targets: CollectionItem[], value: boolean) =>
    run(async () => reportResults(await handlers.onArchive(targets, value), value ? "Archived" : "Restored"));
  const remove = (targets: CollectionItem[]) =>
    run(async () => {
      reportResults(await handlers.onDelete(targets), "Deleted");
      clear();
    });
  const act = (kind: CollectionKind, action: StudioAction, targets: CollectionItem[]) => {
    if (action.result === "copy") {
      // The clipboard write must start inside the click.
      const result = handlers.onAction(kind, action, targets);
      setWorking(true);
      copyLater(result.then((value) => value.text ?? ""))
        .then(
          () =>
            result.then((value) =>
              value.text ? toast.success(value.message ?? "Copied") : toast.info(value.message ?? "Nothing to copy"),
            ),
          (cause: unknown) => toast.error(errorMessage(cause)),
        )
        .finally(() => setWorking(false));
      return;
    }
    run(async () => {
      const result = await handlers.onAction(kind, action, targets);
      if (result.message) toast.success(result.message);
    });
  };

  const tag = (targets: CollectionItem[], add: string[], removeIds: string[]) =>
    run(async () => {
      await handlers.onTag?.(targets, add, removeIds);
    });
  const createTag = (targets: CollectionItem[], name: string) =>
    run(async () => {
      if (!handlers.onCreateTag) return;
      const created = await handlers.onCreateTag(name);
      if (targets.length) await handlers.onTag?.(targets, [created.id], []);
    });
  const pickTag = useCallback((candidate: CollectionTag) => setTagFilter(candidate.id), [setTagFilter]);

  // New items land in the filtered project, else the one BB has open.
  const newProject = filter || project === ALL ? defaultProjectId : project === GLOBAL ? null : project;

  return {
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
  };
}
