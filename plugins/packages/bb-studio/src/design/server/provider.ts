// Designs as a Studio kind: the same `studio_*` provider methods an add-on
// publishes over RPC, called in-process by Studio's hub (src/hub.ts).
import { copyTitle, eachId, type StudioItem, type StudioKind } from "../../kit/contract";
import { mustGet as requireItem, storeActions, storeSearch, type StudioProviderHandlers } from "../../kit/server/index";
import { DESIGN_ICON, PLUGIN_ID, designHref } from "../shared";
import { displayName, type DesignRow, type DesignStore } from "./store";

export const DESIGN_KIND: StudioKind = {
  id: "design",
  label: "Design",
  plural: "Designs",
  icon: DESIGN_ICON,
  columns: [{ id: "screens", label: "Screens" }],
  actions: [],
  create: { mode: "rpc" },
  canArchive: true,
  capabilities: { create: true, move: true, archive: true, delete: true, rename: true, duplicate: true, export: true, comments: false, versions: false, links: false, templates: false },
  mentionProviderId: "design",

  blurb: "UI prototypes.",
  agentHint: "Read it with pages_read and change it with design_screen (op: write) or design_screen (op: edit).",
};

const PREVIEW_CHARS = 140;

/** Visible words from a screen's HTML, for search and previews. */
export function screenText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

export function designText(store: DesignStore, id: string): string {
  return store.screens(id).map((screen) => [`${screen.id} ${screen.caption}`.trim(), screenText(screen.html)].filter(Boolean).join("\n")).join("\n\n");
}

type DesignSummary = { screenCount: number; preview: string | null; text: string };
type SummaryCache = Map<string, { updatedAt: number; summary: DesignSummary }>;
const SUMMARY_CACHE_ENTRIES = 10_000;

/** Screen count, preview, and searchable text, cached per revision: screens can be large HTML blobs. */
function summarize(store: DesignStore, row: DesignRow, summaries: SummaryCache): DesignSummary {
  const cached = summaries.get(row.id);
  if (cached?.updatedAt === row.updated_at) {
    summaries.delete(row.id);
    summaries.set(row.id, cached);
    return cached.summary;
  }
  const screens = store.screens(row.id);
  const screenTexts = screens.map((screen) => screenText(screen.html));
  const latest = screens[0];
  const latestPreview = latest ? [latest.caption, screenTexts[0]].filter(Boolean).join(" · ") : "";
  const preview = latestPreview
    ? (latestPreview.length > PREVIEW_CHARS ? `${latestPreview.slice(0, PREVIEW_CHARS - 1).trimEnd()}…` : latestPreview)
    : null;
  const text = screens
    .map((screen, index) => [`${screen.id} ${screen.caption}`.trim(), screenTexts[index]].filter(Boolean).join("\n"))
    .join("\n\n");
  const summary: DesignSummary = { screenCount: screens.length, preview, text };
  summaries.delete(row.id);
  summaries.set(row.id, { updatedAt: row.updated_at, summary });
  if (summaries.size > SUMMARY_CACHE_ENTRIES) summaries.delete(summaries.keys().next().value!);
  return summary;
}

function makeStudioItem(store: DesignStore, row: DesignRow, summaries: SummaryCache): StudioItem {
  const { screenCount, preview } = summarize(store, row, summaries);
  return {
    id: row.id,
    kind: DESIGN_KIND.id,
    title: row.name.trim(),
    icon: null,
    projectId: row.project_id,
    parentId: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by === "user" || row.updated_by === "agent" ? row.updated_by : null,
    preview,
    facts: [{ id: "screens", value: screenCount.toLocaleString("en-US"), sort: screenCount }],
    badge: null,
    thumbnailUrl: null,
    href: designHref(row.id),
    archived: row.archived_at !== null,
    template: Boolean(row.template),
  };
}

export function toStudioItem(store: DesignStore, row: DesignRow): StudioItem {
  return makeStudioItem(store, row, new Map());
}

/** Studio lists at most this many; past it, Studio keeps tags of items it didn't see. */
const LIST_LIMIT = 10_000;

export function designProvider(deps: { store: DesignStore; changed(id: string): void }): StudioProviderHandlers {
  const { store } = deps;
  const summaries: SummaryCache = new Map();
  const mustGet = (id: string) => requireItem((key) => store.get(key), id, "Design not found.");
  const item = (id: string) => makeStudioItem(store, mustGet(id), summaries);

  return {
    // No panel of its own: the kind's collection is Studio's library filtered to it.
    studio_describe: () => ({ pluginId: PLUGIN_ID, version: 2, panel: null, kinds: [DESIGN_KIND] }),
    studio_get: ({ ids }) => ({ items: ids.flatMap((id) => { const row = store.get(id); return row ? [makeStudioItem(store, row, summaries)] : []; }) }),
    studio_read: ({ id }) => { const row = store.get(id); return { content: row ? summarize(store, row, summaries).text : null }; },
    studio_list: () => {
      const rows = store.list({ includeArchived: true, limit: LIST_LIMIT });
      return { items: rows.map((row) => makeStudioItem(store, row, summaries)), truncated: rows.length === LIST_LIMIT };
    },
    studio_create: ({ kind, projectId }) => {
      if (kind !== DESIGN_KIND.id) throw new Error(`Unknown kind "${kind}".`);
      const row = store.create({ name: "", projectId, by: "app" });
      deps.changed(row.id);
      return { item: makeStudioItem(store, row, summaries) };
    },
    studio_rename: ({ id, title }) =>
      eachId([id], () => {
        mustGet(id);
        store.rename(id, title, "app");
        deps.changed(id);
      }),
    studio_duplicate: ({ id, projectId }) => {
      const row = store.copy(id, { name: copyTitle(mustGet(id).name), projectId, by: "app" });
      deps.changed(row.id);
      return { item: item(row.id) };
    },
    studio_export: ({ id, format }) => {
      if (format !== "html") throw new Error(`Unsupported design format: ${format}`);
      const name = displayName(mustGet(id));
      const screens = store.screens(id);
      if (!screens.length) throw new Error("This design has no screens yet.");
      return { files: screens.map((screen) => ({ name: `${name} ${screen.id}.html`, mime: "text/html", data: Buffer.from(screen.html).toString("base64") })) };
    },
    studio_action: ({ action }) => {
      throw new Error(`Unknown action "${action}".`);
    },
    studio_template: () => { throw new Error("Designs can't be templates."); },
    studio_instantiate: () => { throw new Error("Designs can't be templates."); },
    ...storeActions({
      move: (id: string, projectId: string | null) => {
        mustGet(id);
        store.setProject(id, projectId);
        deps.changed(id);
      },
      archive: (id: string, archived: boolean) => {
        mustGet(id);
        store.setArchived(id, archived);
        deps.changed(id);
      },
      delete: (id: string) => {
        mustGet(id);
        store.delete(id);
        summaries.delete(id);
        deps.changed(id);
      },
    }),
    studio_search: storeSearch({
      find: (query) => store.list({ limit: LIST_LIMIT })
        .map((row) => ({ id: row.id, text: `${displayName(row)}\n${summarize(store, row, summaries).text}` }))
        .filter((row) => row.text.toLowerCase().includes(query.toLowerCase()))
        .slice(0, 200),
      text: (row) => row.text,
    }),
  };
}
