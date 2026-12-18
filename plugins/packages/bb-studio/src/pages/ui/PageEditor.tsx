import { errorMessage, untitled } from "../../kit/format";
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu, SyntaxHighlightingExtension } from "@blocknote/core";
import { CommentsExtension, DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { withCollaboration, YjsThreadStore } from "@blocknote/core/yjs";
import {
  BlockNoteViewEditor,
  DesktopFormattingToolbarController,
  FormattingToolbar,
  FormattingToolbarController,
  getDefaultReactSlashMenuItems,
  getFormattingToolbarItems,
  SuggestionMenuController,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/shadcn";
// BlockNote's stylesheet without the :has() rules that slow typing everywhere in BB.
import "./blocknote.css";
import { itemReferenceFrom } from "../../kit/app/index";
import { clickModifiers } from "../../links/open";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Icon, cn } from "../../kit/ui/index";
import { HTTP_ROOT, HUMAN_USER_ID, MAX_UPLOAD_BYTES, UPLOAD_PATH } from "../constants";
import { type BotView, type PageMetaView } from "../contract";
import { DOCUMENT_FRAGMENT, STUDIO_EMBEDS, THREADS_MAP, type StudioEmbedKind } from "../schema-config";
import { linkEmbed, referenceContent } from "./links";
import { handOffChecklist, PageSideMenu, placeEmbed } from "./block-menu";
import { insertDroppedItem, usePageItemDrop, type PageDropEditor } from "./item-drop";
import { pageSchema } from "./blocks";
import { createHighlighter } from "./code";
import type { PageConnection } from "./connection";
import { authorInfo, usePagesUi } from "./context";
import { useDarkMode } from "./shared";
import { CommentsPortal, PageCommentButton, StartCommentProvider, usePageComments } from "./PageComments";
import { editWhiteboardWhenShown } from "./whiteboard";
import { ImageLightbox, PAGE_IMAGE_OPEN_EVENT, pageImages, type LightboxImage } from "./image-lightbox";
import { pageImageUrl } from "../../kit/pages-contract";
import {
  dictationParagraphs,
  pageFieldKey,
  pageFieldLabel,
  spacedAfter,
  TALK_FIELD_ATTR,
  TALK_FIELD_LABEL_ATTR,
  TALK_INSERT_EVENT,
  toggleTalk,
} from "./talk";

const HUMAN_COLOR = "#2563eb";

const STUDIO_EMBED_SUBTEXT: Record<StudioEmbedKind, string> = {
  drawing: "Embed a whiteboard",
  artifact: "Embed an artifact: image, HTML, PDF or text",
  recording: "Embed a Talk recording",
  mini: "Embed an app",
};
const STUDIO_EMBED_ICONS: Record<StudioEmbedKind, string> = { drawing: "Palette", artifact: "File", recording: "Mic", mini: "AppWindow" };
/** Slash items that make a new item in another add-on and embed it. */
const STUDIO_NEW: { kind: StudioEmbedKind; aliases: string[] }[] = [
  { kind: "drawing", aliases: ["whiteboard", "drawing", "excalidraw", "sketch", "diagram", "draw", "canvas"] },
  { kind: "mini", aliases: ["app", "widget", "interactive", "tracker", "form"] },
];

export type SidePanel = "comments" | null;

const FORMATTING_ITEMS = getFormattingToolbarItems().filter((item) => item.key !== "addCommentButton" && item.key !== "addTiptapCommentButton");

function PageFormattingToolbar() {
  return <FormattingToolbar>{[...FORMATTING_ITEMS, <PageCommentButton key="pageCommentButton" />]}</FormattingToolbar>;
}

function avatarUrl(label: string, background: string): string {
  const glyph = [...label.trim()][0] ?? "?";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="32" fill="${background}"/><text x="32" y="42" font-size="30" text-anchor="middle" font-family="system-ui,sans-serif" fill="white">${glyph.replace(/[<&>"]/g, "")}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

async function uploadFile(pageId: string, file: File): Promise<string> {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error("Files are limited to 15 MB.");
  const buffer = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let index = 0; index < buffer.length; index += 0x8000) {
    binary += String.fromCharCode(...buffer.subarray(index, index + 0x8000));
  }
  const response = await fetch(`${HTTP_ROOT}${UPLOAD_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pageId, name: file.name, mime: file.type, dataBase64: btoa(binary) }),
  });
  const result = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!response.ok || !result.url) throw new Error(result.error ?? `Upload failed (${response.status}).`);
  return result.url;
}

function isoDate(offsetDays: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function nextWeekday(target: number): number {
  const day = new Date().getDay();
  return ((target - day + 7) % 7) || 7;
}

// BlockNote's suggestion menu keys group labels by group name and items by
// title, so a group must be contiguous and titles unique within one list.
function mergeGroups(base: DefaultReactSuggestionItem[], extra: DefaultReactSuggestionItem[]): DefaultReactSuggestionItem[] {
  const items = [...base];
  for (const item of extra) {
    let last = -1;
    items.forEach((candidate, index) => {
      if (candidate.group === item.group) last = index;
    });
    if (last < 0) items.push(item);
    else items.splice(last + 1, 0, item);
  }
  return items;
}

function uniqueTitles(items: DefaultReactSuggestionItem[]): DefaultReactSuggestionItem[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const count = seen.get(item.title) ?? 0;
    seen.set(item.title, count + 1);
    return count ? { ...item, title: `${item.title} (${count + 1})` } : item;
  });
}

export function PageEditor({
  connection,
  page,
  bots,
  pages,
  sidePanel,
  onSidePanel,
  panelSlot,
}: {
  connection: PageConnection;
  page: PageMetaView;
  bots: BotView[];
  pages: PageMetaView[];
  sidePanel: SidePanel;
  onSidePanel(panel: SidePanel): void;
  panelSlot: HTMLElement | null;
}) {
  const sdk = useSdk();
  const ui = usePagesUi();
  const dark = useDarkMode();
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;

  const threadStore = useMemo(
    () =>
      new YjsThreadStore(
        HUMAN_USER_ID,
        connection.doc.getMap(THREADS_MAP),
        new DefaultThreadStoreAuth(HUMAN_USER_ID, "editor"),
      ),
    [connection],
  );


  const editor = useCreateBlockNote(
    withCollaboration({
      schema: pageSchema,
      domAttributes: { editor: { "aria-label": "Page content" } },
      collaboration: {
        fragment: connection.doc.getXmlFragment(DOCUMENT_FRAGMENT),
        user: { name: "You", color: HUMAN_COLOR },
        provider: { awareness: connection.awareness },
        showCursorLabels: "activity",
      },
      extensions: [
        SyntaxHighlightingExtension({ createHighlighter }),
        CommentsExtension({
          threadStore,
          resolveUsers: async (ids: string[]) =>
            ids.map((id) => {
              const info = authorInfo(id, botsRef.current);
              return {
                id,
                username: info.name,
                avatarUrl: avatarUrl(info.avatar || info.name, id === HUMAN_USER_ID ? HUMAN_COLOR : "#7c3aed"),
              };
            }),
        }),
      ],
      // A link in the text opens by Studio's rule (src/ui/studio-open.tsx),
      // through openLink below, never in a new window.
      links: { onClick: () => true },
      uploadFile: (file: File) => uploadFile(page.id, file),
      // A file uploaded before Pages was built into Studio, at the old plugin's
      // address; a local image path an agent wrote before pages imported them.
      resolveFileUrl: async (url: string) => pageImageUrl(page.id, url),
      // BlockNote eases nesting changes over 0.3s, which makes Tab feel slow.
      animations: false,
      pasteHandler: ({ event, editor, defaultPasteHandler }) => {
        // A copied item reference becomes a mention pill, or a link when it isn't a Studio item Pages knows.
        const reference = itemReferenceFrom(event.clipboardData);
        if (reference) {
          editor.insertInlineContent(referenceContent(reference) as never);
          return true;
        }
        const embed = linkEmbed(event.clipboardData?.getData("text/plain") ?? "", window.location.origin);
        const block = editor.getTextCursorPosition().block;
        if (!embed || block.type !== "paragraph" || !Array.isArray(block.content) || block.content.length > 0) return defaultPasteHandler();
        editor.updateBlock(block, { type: "embed", props: embed });
        const [next] = editor.insertBlocks([{ type: "paragraph" }], block, "after");
        if (next) editor.setTextCursorPosition(next, "start");
        return true;
      },
    }),
    [connection, threadStore],
  );

  const slashItemsCache = useRef<{ editor: typeof editor; pageId: string; items: DefaultReactSuggestionItem[] } | null>(null);
  const getSlashItems = useCallback(() => {
    if (slashItemsCache.current && slashItemsCache.current.editor === editor && slashItemsCache.current.pageId === page.id) {
      return slashItemsCache.current.items;
    }
    const custom: DefaultReactSuggestionItem[] = [
      {
        title: "Hand to agent",
        subtext: "Start an agent on this checklist item",
        aliases: ["agent", "delegate", "assign", "handoff", "checkbox", "to do"],
        group: "Studio",
        icon: <Icon name="Sent" className="size-4" />,
        onItemClick: () => {
          const block = editor.getTextCursorPosition().block;
          if (block.type !== "checkListItem") { toast.error("Select a checklist item first."); return; }
          void handOffChecklist(uiRef.current, page.id, block.id);
        },
      },
      {
        title: "Callout",
        subtext: "Highlight a note, tip or warning",
        aliases: ["note", "tip", "warning", "info"],
        group: "Basic blocks",
        icon: <Icon name="Info" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "callout" }),
      },
      {
        title: "Mermaid diagram",
        subtext: "Flowchart, sequence, Gantt and more",
        aliases: ["mermaid", "diagram", "flowchart", "sequence", "gantt"],
        group: "Advanced",
        icon: <Icon name="Workflow" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "mermaid" }),
      },
      {
        title: "HTML",
        subtext: "Custom HTML, CSS and scripts",
        aliases: ["html", "iframe", "widget", "custom"],
        group: "Advanced",
        icon: <Icon name="Code" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "html" }),
      },
      {
        title: "Chart",
        subtext: "Bar, line, area or pie chart from data",
        aliases: ["graph", "plot", "bar", "line", "pie"],
        group: "Data",
        icon: <Icon name="ChartColumn" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "chart" }),
      },
      {
        title: "Stats",
        subtext: "A row of key numbers",
        aliases: ["metrics", "kpi", "numbers"],
        group: "Data",
        icon: <Icon name="GridView" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "stats" }),
      },
      {
        title: "Link preview",
        subtext: "Embed a link as a card",
        aliases: ["bookmark", "embed", "url"],
        group: "Media",
        icon: <Icon name="ExternalLink" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "embed", props: { kind: "bookmark" } }),
      },
      {
        title: "Page link",
        subtext: "Embed another page as a card",
        aliases: ["subpage", "embed page"],
        group: "Media",
        icon: <Icon name="studio/pages" fallback="FileText" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "embed", props: { kind: "page" } }),
      },
      {
        title: "Thread",
        subtext: "Embed a BB thread as a card",
        aliases: ["chat", "conversation"],
        group: "Media",
        icon: <Icon name="MessageSquare" className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "embed", props: { kind: "thread" } }),
      },
      // A whiteboard is made here with "Whiteboard" below; an existing one is pasted as a link.
      ...(Object.keys(STUDIO_EMBEDS) as StudioEmbedKind[]).filter((kind) => kind !== "drawing").map((kind) => ({
        title: STUDIO_EMBEDS[kind].label,
        subtext: STUDIO_EMBED_SUBTEXT[kind],
        aliases: [kind, STUDIO_EMBEDS[kind].pluginId, "studio", "embed"],
        group: "Studio",
        icon: <Icon name={STUDIO_EMBED_ICONS[kind]} className="size-4" />,
        onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "embed", props: { kind } }),
      })),
      ...STUDIO_NEW.map(({ kind, aliases }) => ({
        // A new drawing is a whiteboard to sketch on in place.
        title: kind === "drawing" ? "Whiteboard" : `New ${STUDIO_EMBEDS[kind].label.toLowerCase()}`,
        subtext: kind === "drawing" ? "Sketch in the page" : `Make ${/^[aeiou]/i.test(STUDIO_EMBEDS[kind].label) ? "an" : "a"} ${STUDIO_EMBEDS[kind].label.toLowerCase()} and embed it here`,
        aliases: [...aliases, "new", "create", "studio"],
        group: "Studio",
        icon: <Icon name={STUDIO_EMBED_ICONS[kind]} className="size-4" />,
        onItemClick: () => {
          // The block the menu was opened in; the cursor may move while the item is made.
          const blockId = editor.getTextCursorPosition().block.id;
          void uiRef.current.createItem(page.id, STUDIO_EMBEDS[kind].pluginId, kind).then(
            (item) => {
              if (kind === "drawing") editWhiteboardWhenShown(item.id);
              placeEmbed(editor, blockId, { kind, target: item.id });
            },
            (error) => toast.error(errorMessage(error)),
          );
        },
      })),
    ];
    const items = mergeGroups(getDefaultReactSlashMenuItems(editor), custom);
    slashItemsCache.current = { editor, pageId: page.id, items };
    return items;
  }, [editor, page.id]);

  const fieldKey = pageFieldKey(page.id);
  const slashMenuItems = useCallback(
    async (query: string) => {
      // Offered only while Talk is installed and loaded.
      const talk = document.documentElement.dataset.bbTalk
        ? [
            {
              title: "Dictate",
              subtext: "Speak and Talk types it here",
              aliases: ["talk", "voice", "speak", "transcribe", "mic"],
              group: "Talk",
              icon: <Icon name="Mic" className="size-4" />,
              onItemClick: () => void toggleTalk(fieldKey),
            },
          ]
        : [];
      return filterSuggestionItems([...getSlashItems(), ...talk], query);
    },
    [getSlashItems, fieldKey],
  );

  // Talk dictates at the cursor. Before the user has put the cursor in the
  // page, a dictation goes at the end instead of the top.
  const fieldRef = useRef<HTMLDivElement>(null);
  // Links in the page and its comments go through the link router
  // (src/links/router.ts): the workbench, Mod-click the second pane, Shift a
  // window, a web URL in BB's browser. ItemGestures takes Mod- and
  // Shift-clicks on in-app links first, and cancels the click it takes.
  const openLink = useCallback((event: ReactMouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey) return;
    const link = (event.target as Element | null)?.closest?.("a[href]:not([download])");
    const href = link?.getAttribute("href");
    if (!href) return;
    event.preventDefault();
    uiRef.current.openLink(href, { modifiers: clickModifiers(event) });
  }, []);
  // A thread, a document or a tab dropped on the page: a mention or an embed card where it was dropped (item-drop.tsx).
  const itemDrop = usePageItemDrop((item, blockId) => {
    if (!editor.isEditable) return false;
    return insertDroppedItem(editor as unknown as PageDropEditor, item, blockId, (id, props) => placeEmbed(editor, id, props));
  });
  const cursorPlaced = useRef(false);
  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const onInsert = (event: Event) => {
      const text = (event as CustomEvent<{ text?: unknown }>).detail?.text;
      const paragraphs = typeof text === "string" && editor.isEditable ? dictationParagraphs(text) : [];
      if (!paragraphs.length) return;
      event.preventDefault();
      if (!cursorPlaced.current) {
        const last = editor.document[editor.document.length - 1];
        if (last?.type === "paragraph" && Array.isArray(last.content) && last.content.length === 0) {
          editor.setTextCursorPosition(last, "end");
        } else if (last) {
          const inserted = editor.insertBlocks(
            paragraphs.map((paragraph) => ({ type: "paragraph" as const, content: paragraph })),
            last,
            "after",
          );
          editor.setTextCursorPosition(inserted[inserted.length - 1]!, "end");
          cursorPlaced.current = true;
          return;
        }
        cursorPlaced.current = true;
      }
      const inline = editor.transact((tr) => {
        const { $from, from, to } = tr.selection;
        if (!$from.parent.isTextblock) return false;
        tr.insertText(spacedAfter($from.parent.textBetween(0, $from.parentOffset, undefined, " "), paragraphs[0]!), from, to);
        return true;
      });
      const rest = inline ? paragraphs.slice(1) : paragraphs;
      if (!rest.length) return;
      const inserted = editor.insertBlocks(
        rest.map((paragraph) => ({ type: "paragraph" as const, content: paragraph })),
        editor.getTextCursorPosition().block,
        "after",
      );
      editor.setTextCursorPosition(inserted[inserted.length - 1]!, "end");
    };
    field.addEventListener(TALK_INSERT_EVENT, onInsert);
    return () => field.removeEventListener(TALK_INSERT_EVENT, onInsert);
  }, [editor]);

  // An image opens in the lightbox from its expand button or a double-click;
  // a single click still selects it for resizing and its caption.
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; index: number } | null>(null);
  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const open = (target: HTMLImageElement | null | undefined) => {
      if (!target) return;
      const { images, elements } = pageImages(field);
      const index = elements.indexOf(target);
      if (index >= 0) setLightbox({ images, index });
    };
    const onOpen = (event: Event) =>
      open((event.target as Element).closest(".bn-visual-media-wrapper")?.querySelector<HTMLImageElement>("img.bn-visual-media"));
    const onDoubleClick = (event: MouseEvent) => {
      const target = (event.target as Element | null)?.closest?.<HTMLImageElement>('[data-content-type="image"] img.bn-visual-media');
      if (!target) return;
      event.preventDefault();
      open(target);
    };
    field.addEventListener(PAGE_IMAGE_OPEN_EVENT, onOpen);
    field.addEventListener("dblclick", onDoubleClick);
    return () => {
      field.removeEventListener(PAGE_IMAGE_OPEN_EVENT, onOpen);
      field.removeEventListener("dblclick", onDoubleClick);
    };
  }, []);
  const closeLightbox = useCallback(() => setLightbox(null), []);
  const stepLightbox = useCallback((index: number) => setLightbox((current) => current && { ...current, index }), []);

  const mentionItems = useCallback(async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    const insert = (kind: string, target: string, label: string) => () => {
      editor.insertInlineContent([{ type: "mention", props: { kind, target, label } } as never, " "]);
    };
    const pageItems = pagesRef.current
      .filter((candidate) => candidate.id !== page.id && !candidate.archived)
      .map((candidate) => ({
        title: untitled(candidate.title),
        group: "Pages",
        icon: candidate.icon ? <span className="text-base leading-none">{candidate.icon}</span> : <Icon name="studio/pages" fallback="FileText" className="size-4" />,
        onItemClick: insert("page", candidate.id, untitled(candidate.title)),
      }));
    const dates = [
      { title: "Today", offset: 0 },
      { title: "Tomorrow", offset: 1 },
      { title: "Next Monday", offset: nextWeekday(1) },
      { title: "Next Friday", offset: nextWeekday(5) },
    ].map(({ title, offset }) => {
      const iso = isoDate(offset);
      return { title, subtext: iso, aliases: [iso, "date"], group: "Dates", icon: <Icon name="Calendar" className="size-4" />, onItemClick: insert("date", iso, iso) };
    });
    if (/^\d{4}-\d{2}-\d{2}$/.test(query.trim())) {
      dates.unshift({
        title: query.trim(),
        subtext: "Date",
        aliases: [],
        group: "Dates",
        icon: <Icon name="Calendar" className="size-4" />,
        onItemClick: insert("date", query.trim(), query.trim()),
      });
    }
    let threadItems: DefaultReactSuggestionItem[] = [];
    if (query.trim().length >= 2) {
      try {
        const threads = (await sdk.threads.list({ projectId: page.projectId ?? undefined, limit: 50 })) as {
          id: string;
          title?: string | null;
        }[];
        threadItems = threads
          .filter((thread) => thread.title)
          .map((thread) => ({
            title: thread.title!,
            group: "Threads",
            icon: <Icon name="MessageSquare" className="size-4" />,
            onItemClick: insert("thread", thread.id, thread.title!),
          }));
      } catch {
        // Thread suggestions are optional.
      }
    }
    let studioItems: DefaultReactSuggestionItem[] = [];
    if (query.trim()) {
      try {
        studioItems = (await ui.studioItems()).map((item) => ({
          title: item.title,
          subtext: item.kindLabel,
          group: "Studio",
          icon: item.icon ? <span className="text-base leading-none">{item.icon}</span> : <Icon name={item.kindIcon} className="size-4" />,
          onItemClick: insert("item", `${item.pluginId}:${item.id}`, item.title),
        }));
      } catch {
        // Studio suggestions are optional.
      }
    }
    return uniqueTitles(filterSuggestionItems([...pageItems, ...dates, ...threadItems, ...studioItems], query).slice(0, 30));
  }, [editor, sdk, ui, page.id, page.projectId]);

  const onCommentsOpen = useCallback((open: boolean) => onSidePanel(open ? "comments" : null), [onSidePanel]);
  const comments = usePageComments({ editor, threadStore, connection, open: sidePanel === "comments", onOpenChange: onCommentsOpen, pageTitle: page.title });
  // FormattingToolbarController mounts BlockNote's useVirtualKeyboard hook even
  // on desktop, causing forced layout and --bn-vv-* style invalidation on <html>.
  // Use DesktopFormattingToolbarController unless on a coarse-pointer device.
  const [desktopToolbar] = useState(() => typeof window === "undefined" || !window.matchMedia?.("(pointer: coarse)").matches);

  return (
    <StartCommentProvider start={comments.startDraft}>
    <BlockNoteView
      editor={editor}
      theme={dark ? "dark" : "light"}
      slashMenu={false}
      sideMenu={false}
      comments={false}
      formattingToolbar={false}
      renderEditor={false}
      className="pages-editor flex min-h-0 min-w-0 flex-1"
    >
      <div
        ref={fieldRef}
        className={cn("pages-main relative min-w-0 flex-1", comments.pulse && "pages-comment-pulse")}
        {...itemDrop.handlers}
        {...{ [TALK_FIELD_ATTR]: fieldKey, [TALK_FIELD_LABEL_ATTR]: pageFieldLabel(page.title) }}
        onFocus={() => (cursorPlaced.current = true)}
        onClick={openLink}
      >
        <BlockNoteViewEditor />
        {itemDrop.indicator}
      </div>
      {lightbox ? <ImageLightbox images={lightbox.images} index={lightbox.index} onIndex={stepLightbox} onClose={closeLightbox} /> : null}
      <CommentsPortal slot={panelSlot}>{comments.panel}</CommentsPortal>
      <PageSideMenu pageId={page.id} />
      <SuggestionMenuController triggerCharacter="/" getItems={slashMenuItems} />
      <SuggestionMenuController triggerCharacter="@" getItems={mentionItems} />
      {desktopToolbar ? (
        <DesktopFormattingToolbarController formattingToolbar={PageFormattingToolbar} />
      ) : (
        <FormattingToolbarController formattingToolbar={PageFormattingToolbar} />
      )}
    </BlockNoteView>
    </StartCommentProvider>
  );
}
