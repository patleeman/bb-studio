import { useCallback, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { StudioAction } from "../contract";
import { plural } from "../format";
import type { ActionResults, CollectionItem, CollectionKind, GroupBy } from "./selection";
import type { CollectionTag } from "./tags";

export interface CreateMenuItem {
  id: string;
  label: string;
  icon: string;
  separated?: boolean;
  onSelect(projectId: string | null): void;
}

export interface CollectionHandlers {
  onOpen(item: CollectionItem): void;
  onNewThread(items: CollectionItem[]): void;
  onMove(items: CollectionItem[], projectId: string | null): Promise<ActionResults>;
  onArchive(items: CollectionItem[], archived: boolean): Promise<ActionResults>;
  onDelete(items: CollectionItem[]): Promise<ActionResults>;
  onAction(kind: CollectionKind, action: StudioAction, items: CollectionItem[]): Promise<{ message: string | null; text: string | null }>;
  /** Item keys whose content matches, beyond title matches, each with the text that matched if known. */
  onSearch?(query: string): Promise<ReadonlyMap<string, string | null>>;
  /** Tagging, when the collection has `tags`. */
  onTag?(items: CollectionItem[], add: string[], remove: string[]): Promise<void>;
  /** Makes a tag, or returns the one with this name. */
  onCreateTag?(name: string): Promise<CollectionTag>;
  onRenameTag?(tag: CollectionTag, name: string): Promise<void>;
  onDeleteTag?(tag: CollectionTag): Promise<void>;
  onDuplicate?(item: CollectionItem): Promise<void>;
  /** Stars or unstars items; the row menu offers it when given. */
  onStar?(items: CollectionItem[], starred: boolean): Promise<void>;
  onSetTemplate?(item: CollectionItem, template: boolean): Promise<void>;
  exportFormats?(item: CollectionItem): readonly { format: string; label: string }[];
  onExport?(item: CollectionItem, format: string): Promise<void>;
  onExportBulk?(items: CollectionItem[]): Promise<void>;
}

/**
 * A host that filters for itself, like Studio's query bar: `items` arrive
 * filtered, `bar` takes the search box's place and `rail` sits beside the list.
 */
export interface CollectionFilter {
  bar: ReactNode;
  /** null while it loads, which keeps its room so the list doesn't jump. */
  rail?: ReactNode;
  /** Shown at the start of the toolbar, e.g. filter menus. */
  toolbar?: ReactNode;
  /** The words searched for, to highlight. */
  text: string;
  /** Item keys whose content matched, with the text that matched if known. */
  snippets: ReadonlyMap<string, string | null>;
  /** Whether the items are archived ones, so bulk actions restore. */
  archived: boolean;
  /** Shown when no item matches. */
  empty: string;
  /** "given" keeps the host's order, ungrouped (e.g. newest-starred first). */
  order?: "given";
}

/** Items shown first, in a group of their own (a thread's items in its workbench). */
export interface LeadingGroup {
  id: string;
  label: string;
  keys: ReadonlySet<string>;
}

export const GROUP_LABELS: Record<GroupBy, string> = {
  thread: "Thread",
  project: "Project",
  kind: "Kind",
  tag: "Tag",
  none: "None",
};

/** The group of items with no thread, project or tag. */
export const NO_GROUP: Record<Exclude<GroupBy, "none">, string> = {
  thread: "No thread",
  project: "No project",
  kind: "No kind",
  tag: "No tag",
};

export const ALL = "all";
export const GLOBAL = "global";
export const UNTAGGED = "untagged";

export function useStoredState<T extends string>(key: string, fallback: T, allowed?: readonly T[]): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(key) as T | null;
      return stored !== null && (!allowed || allowed.includes(stored)) ? stored : fallback;
    } catch {
      return fallback;
    }
  });
  const set = useCallback(
    (next: T) => {
      setValue(next);
      try {
        localStorage.setItem(key, next);
      } catch {
        // Private windows can refuse storage; the choice lasts this session.
      }
    },
    [key],
  );
  return [value, set];
}

/**
 * Copies text that is still being fetched. Handing the clipboard a promise
 * keeps the click's permission in Safari, which drops it after an await.
 */
export function copyLater(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem === "undefined") return text.then((value) => navigator.clipboard.writeText(value));
  return navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) })]);
}

export function reportResults(results: ActionResults, verb: string, noun = "item") {
  if (results.done.length) toast.success(`${verb} ${plural(results.done.length, noun)}`);
  if (results.failed.length) toast.error(`Couldn't ${verb.toLowerCase()} ${plural(results.failed.length, noun)}: ${results.failed[0]!.error}`);
}
