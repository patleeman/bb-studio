import type { StudioChanged } from "../kit/server/core";
import type { StudioServices } from "../services";
// Designs, built into Studio: UI prototypes and slide decks made with agents.
//
// A design is a set of rounds; each round holds a few options; each option is
// one self-contained HTML screen. Agents write screens with the design_* tools,
// the canvas shows them newest round first, and a reviewer agent checks the
// work in a hidden thread.
//
// This was the Studio Design plugin (id `design`). Its items keep that id as
// their namespace; its agent tools, skill, mention provider, message
// directive, question form and thread tab keep their names
// (docs/merging-add-ons.md).
import { studioSchemas } from "../kit/contract";
import { markStudioLine } from "../kit/relayed";
import { createChangeBus, defineItemMention, serveBytes, type BackupHandlers, type StudioProviderHandlers } from "../kit/server/index";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { callText, safeEnd } from "../paging";
import { rpcContract } from "./contract";
import { printCsp, printPage } from "./server/print";
import { applyTextEdit } from "./server/text-edit";
import { DESIGN_UPDATE_TYPE, PLUGIN_ID, REALTIME_CHANNEL, ROUTE_SEGMENT, SCREEN_ID, VIEWPORT_NAMES, MIN_SIDE, MAX_SIDE, frameSize, parseViewport, designHref, parseSteps, QUESTIONS_RENDERER, screenUrl, versionUrl } from "./shared";
import { DesignStore, GENERATED_STYLE_ID, displayName, type Writer } from "./server/store";
import { designProvider, screenText } from "./server/provider";
import { designBackupHandlers } from "./server/backup";
import { withScreenScript } from "./server/screen-script";
import { describeElement, describePosition, quoted } from "./pins";
import { markWords, parseMarks, type Mark } from "./sketch";
import { BrowserUnavailable, imageDataUrl, lastJson, withBrowser, type BrowserDeps } from "./server/browser";
import { captureChunkScript, captureScript, captureShotScript, pictureScreen, sketchPictureScript } from "./server/pictures";
import { syncStudioStyle, STUDIO_STYLE_NAME } from "./server/studio-style";
import { runDesignReview } from "./server/review-runner";
import { MAX_REVIEWS_IN_A_ROW, ReviewQueue } from "./server/review-queue";
import type { CommentRow, DesignRow, ReplyRow, ScreenRow } from "./server/store";
import { MAX_OTHER_CHARS, MAX_TEXT_CHARS, summarizeAnswers, type Answers, type QuestionForm } from "./questions";

const optionSchema = z.object({ label: z.string().trim().min(1).max(120), description: z.string().max(240).optional() });
const questionSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string().min(1).max(40), kind: z.enum(["choice", "multi"]), question: z.string().trim().min(1).max(200), help: z.string().max(300).optional(), options: z.array(optionSchema).min(2).max(8), other: z.boolean().optional().describe("Also offer a free-text \"Other\".") }),
  z.object({ id: z.string().min(1).max(40), kind: z.literal("text"), question: z.string().trim().min(1).max(200), help: z.string().max(300).optional(), placeholder: z.string().max(120).optional() }),
  z.object({ id: z.string().min(1).max(40), kind: z.literal("scale"), question: z.string().trim().min(1).max(200), help: z.string().max(300).optional(), minLabel: z.string().trim().min(1).max(40), maxLabel: z.string().trim().min(1).max(40) }),
]);
/** What the form sends back; untrusted, so kept to plain values. A multi pick holds up to 8 options plus "Other". */
export const answersSchema = z.record(z.string().max(40), z.union([z.string().max(MAX_TEXT_CHARS), z.array(z.string().max(MAX_OTHER_CHARS)).max(9), z.number().int().min(1).max(5), z.object({ decide: z.literal(true) })]));

/** Generous for one hand-written screen; keeps a runaway write from filling the database. */
const MAX_SCREEN_CHARS = 400_000;
/** A style's CSS: tokens and base rules, not whole screens. */
const MAX_STYLE_CSS = 40_000;
/** Above this, reading a design (pages_read) lists screens instead of inlining their HTML. */
const MAX_READ_CHARS = 120_000;

export const DESIGNS_USAGE = [
  "usage: bb studio designs <command>",
  "  list                       List designs",
  "  show <id>                  Print a design's rounds, screens and open comments as JSON",
  "  html <id> <screen>         Print one screen's HTML",
  "  rename <id> <new-name>     Rename a design",
  "  delete <id>                Delete a design",
].join("\n");

/** Available in every agent session (list/read/create go through pages_list, pages_read, pages_create). */
export const DESIGN_TOOLS = ["design_save_style", "design_styles", "design_rename", "design_ask", "design_ready", "design_write_screen", "design_edit_screen", "design_capture_screen", "design_comments", "design_resolve_comments", "design_reply_comment"];

export interface BuiltinDesigns {
  store: DesignStore;
  /** Studio's provider methods, which the hub calls in-process. */
  provider: StudioProviderHandlers;
  /** Its section of a Studio backup, still named `design`. */
  backup: BackupHandlers;
  /** `bb studio designs …` */
  cli(argv: string[], ctx: { threadId?: string | null; projectId?: string | null }): Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  dispose(): void;
}

/** What else goes with a comment: its replies so far, and for a sketch whether its picture is attached (or why not). */
export type CommentExtras = { replies?: Pick<ReplyRow, "author" | "body">[]; picture?: { attached: true } | { attached: false; reason: string } };

/** A sentence ends with one full stop. */
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);

/**
 * What the agent receives for a comment: which pin on which screen, the
 * spot and the element under it, the note, any marks drawn with it, the
 * thread so far, and how to act on it.
 * `screen` is the comment's screen, when it still exists.
 */
export function commentMessage(design: Pick<DesignRow, "id" | "name">, comment: CommentRow, screen?: Pick<ScreenRow, "title" | "caption" | "viewport" | "html"> | null, extras: CommentExtras = {}): string {
  const name = design.name.trim() || "Untitled design";
  const screenName = screen ? (screen.title.trim() || screen.caption.trim()) : "";
  const stepLabel = comment.step && screen ? parseSteps(screen.html).find((step) => step.id === comment.step)?.label : undefined;
  const where = [
    `screen ${comment.screen_id}${screenName ? ` ${quoted(screenName, 200)}` : ""}`,
    comment.step ? `, step ${quoted(comment.step)}${stepLabel && stepLabel !== comment.step ? ` (${stepLabel})` : ""}` : "",
  ].join("");
  const element = describeElement({ role: comment.element_role, name: comment.element_name, text: comment.element_text, html: comment.element_html });
  // Pixels only while the screen (and so its frame size) still exists.
  const position = comment.x !== null && comment.y !== null ? describePosition({ x: comment.x, y: comment.y }, screen ? frameSize(screen.viewport) : null) : "";
  const spot = [element, position ? `at ${position}` : ""].filter(Boolean).join(", ");
  const text = comment.element_text.trim();
  const fence = codeFence(comment.element_html);
  const marks = parseMarks(comment.marks);
  const frame = screen ? frameSize(screen.viewport) : null;
  const replies = extras.replies ?? [];
  return [
    `${marks.length && !comment.body.trim() ? "Sketch" : "Comment"}${comment.pin ? ` pin ${comment.pin}` : ""} on ${where} of the design ${quoted(name, 200)} (id ${design.id}, comment ${comment.id}):`,
    "",
    ...(comment.body.trim() ? comment.body.split("\n").map((line) => `> ${line}`) : ["(No note: the marks below say it.)"]),
    "",
    ...(marks.length ? [
      `Marks drawn on the screen (${marks.length}):`,
      ...marks.map((mark, index) => `${index + 1}. ${sentence(markWords(mark, frame))}`),
      ...(extras.picture?.attached ? ["A picture of the screen with the marks drawn on it is attached."] : extras.picture ? [`No picture of the marks: ${sentence(extras.picture.reason)}`] : []),
      "",
    ] : []),
    ...(replies.length ? [
      "Replies so far:",
      ...replies.map((reply) => `- ${reply.author === "agent" ? "You" : "The user"}: ${reply.body.replace(/\s*\n\s*/g, " ")}`),
      "",
    ] : []),
    ...(spot ? [`Where: ${spot}.`] : []),
    `Element: selector ${inlineCode(comment.selector)}${text ? `, text ${quoted(text, 160)}` : ""}`,
    `${fence}html`,
    comment.element_html,
    fence,
    "",
    `Change only what the comment asks, on screen ${comment.screen_id}, with design_screen (op: edit). Then resolve it with design_review (op: resolve, commentIds: ["${comment.id}"]). To answer in the comment's thread instead, use design_review (op: reply).`,
  ].join("\n");
}

/** What the agent receives when the user replies on a comment it already has. */
export function replyMessage(design: Pick<DesignRow, "id" | "name">, comment: CommentRow, reply: Pick<ReplyRow, "body">): string {
  const name = design.name.trim() || "Untitled design";
  const original = comment.body.trim() ? comment.body.trim().replace(/\s*\n\s*/g, " ") : "a sketch";
  return [
    `The user replied on comment${comment.pin ? ` pin ${comment.pin}` : ""} on screen ${comment.screen_id} of the design ${quoted(name, 200)} (id ${design.id}, comment ${comment.id}):`,
    "",
    ...reply.body.split("\n").map((line) => `> ${line}`),
    "",
    `The comment was: ${quoted(original, 300)}.`,
    "",
    `Change the screen with design_screen (op: edit) if the reply asks for it, answer with design_review (op: reply, commentId: "${comment.id}") if it asks a question, and resolve the comment with design_review (op: resolve) once it's done.`,
  ].join("\n");
}

/** The longest run of backticks in `text`. */
const longestTicks = (text: string) => Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
/** A Markdown code fence that `text` can't close early. */
export function codeFence(text: string): string {
  return "`".repeat(Math.max(3, longestTicks(text) + 1));
}
/** `text` as inline code, whatever backticks it holds. */
export function inlineCode(text: string): string {
  const ticks = "`".repeat(longestTicks(text) + 1);
  return text.includes("`") ? `${ticks} ${text} ${ticks}` : `${ticks}${text}${ticks}`;
}

/**
 * Screens run the agent's HTML and scripts. The sandbox gives them an opaque
 * origin even when opened directly, so they can't reach BB's cookies, storage
 * or API. Fonts, images and scripts may load from https (Google Fonts, CDNs).
 */
const SCREEN_CSP = [
  "sandbox allow-scripts allow-forms allow-modals allow-popups",
  "default-src 'none'",
  "script-src 'unsafe-inline' https:",
  "style-src 'unsafe-inline' https:",
  "img-src data: blob: https:",
  "font-src data: https:",
  "media-src data: blob: https:",
  "connect-src https:",
].join("; ");

/** Where findings go matches review(): the design's own thread, not necessarily the caller's. */
export const DESIGN_READY_DESCRIPTION = "Mark a round ready for background review (reports findings in the design's own thread only if something needs fixing). Pass skipReview for trivial edits.";

/**
 * A screen as the canvas loads it, with the canvas script added; or, for
 * Download HTML, the agent's HTML as written, saved as a file.
 */
export function screenResponse(screen: Pick<ScreenRow, "id" | "html">, download: boolean): Response {
  return serveBytes(download ? screen.html : withScreenScript(screen.html), {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": SCREEN_CSP,
    ...(download ? { "content-disposition": `attachment; filename="${screen.id}.html"` } : {}),
  });
}

/** Registers designs' RPC, HTTP routes, agent tools and mention provider on Studio. Studio has run the migrations. */
export function registerDesign(bb: BbPluginApi, db: Database.Database, services: Pick<StudioServices, "created">, notify: StudioChanged): BuiltinDesigns {
  const store = new DesignStore(db);
  const studio = studioSchemas(z);
  // The "BB Studio" style follows the theme code (src/design/server/studio-style.ts).
  try { syncStudioStyle(store); } catch (error) { bb.log.warn(`Couldn't save the ${STUDIO_STYLE_NAME} style: ${String(error)}`); }
  /** A headless browser from BB's Browser Automation plugin, on this server's machine. */
  const browser: BrowserDeps = {
    callRpc: (args) => (bb.sdk.plugins.callRpc as (input: typeof args) => Promise<unknown>)(args),
    hostId: async () => (await bb.sdk.system.config()).primaryHostId ?? null,
  };

  // Agents write a screen at a time; Studio only needs to hear about it now and then.
  const changeBus = createChangeBus({ bb, notify, channel: REALTIME_CHANNEL, pluginId: PLUGIN_ID, schemas: studio, event: (id, updatedAt, by) => ({ type: DESIGN_UPDATE_TYPE, designId: id, updatedAt, by }), delayMs: 1000 });
  const changed = (id: string, updatedAt: number, by: Writer | "studio") => {
    reviews.screensChanged(id);
    changeBus.changed(id, updatedAt, by);
  };
  /** Tells Studio an agent made a design, so it is linked to the thread. */
  const created = (id: string, threadId: string) => services.created({ pluginId: PLUGIN_ID, id }, threadId);

  // ---------------------------------------------------------------------
  // Reviews (src/server/review.ts, src/server/review-queue.ts). The latest per
  // design lives in memory: a restart forgets it, and the canvas then shows no status.
  // ---------------------------------------------------------------------
  const pausedNote = [
    `That's ${MAX_REVIEWS_IN_A_ROW} reviews in a row that found problems, so automatic review is paused for this design.`,
    "Fix what you can, then tell the user plainly: review paused after " + MAX_REVIEWS_IN_A_ROW + " rounds, and what still needs work.",
    "Don't call design_review (op: ready) again until the user edits or comments on the design, or asks for another review (then pass userAsked).",
  ].join(" ");
  const reviews = new ReviewQueue({
    revision: (designId, screenIds) => JSON.stringify(screenIds.map((id) => store.screen(designId, id)?.updated_at ?? null)),
    publish(designId) {
      if (store.get(designId)) changed(designId, store.bump(designId, "agent"), "agent");
    },
    warn: (message) => bb.log.warn(message),
    async report(designId, { screenIds, requesterThreadId }, findings, paused) {
      const row = store.get(designId);
      if (!row) return;
      const round = screenIds.length ? Number(screenIds[0]!.slice(0, -1)) : null;
      await bb.sdk.threads.send({
        threadId: row.thread_id ?? requesterThreadId,
        input: [{ type: "text", mentions: [], text: [markStudioLine(`The reviewer checked ${round ? `round ${round}` : "the screens"} of "${displayName(row)}" and found problems:`), "", findings, "", paused ? pausedNote : "Fix them, then call design_review (op: ready) again."].join("\n") }],
        mode: "queue-if-active",
      });
    },
    run: (designId, request, signal) => runDesignReview(bb, store, designId, request, signal),
  });

  /**
   * A picture of a sketch's screen with its marks drawn on, as a data URL:
   * the screen loaded headless at its frame size (src/design/server/pictures.ts).
   */
  async function sketchPicture(threadId: string, comment: CommentRow, screen: ScreenRow, marks: Mark[]): Promise<string> {
    const frame = frameSize(screen.viewport);
    const url = bb.server.loopbackBaseUrl + screenUrl(comment.design_id, screen.id, screen.updated_at) + (comment.step ? `#${encodeURIComponent(comment.step)}` : "");
    return withBrowser(browser, threadId, async (run) => {
      const result = await run(sketchPictureScript({ url, frame, marks }), 45_000);
      const image = result.images[0];
      if (!image) throw new BrowserUnavailable("the browser took no picture");
      return imageDataUrl(browser, image);
    }, AbortSignal.timeout(75_000));
  }

  /** Posts a comment to the design's conversation, with a picture of its marks; it waits for a running turn instead of cutting in. */
  const sendingComments = new Map<string, Promise<void>>();
  function sendToThread(row: DesignRow, comment: CommentRow): Promise<void> {
    if (store.comment(comment.id)?.sent_at !== null) return Promise.resolve();
    const pending = sendingComments.get(comment.id);
    if (pending) return pending;
    const task = (async () => {
      const screen = store.screen(row.id, comment.screen_id);
      const marks = parseMarks(comment.marks);
      const replies = store.replies(comment.id);
      let picture: string | null = null;
      let missing = "";
      if (marks.length) {
        if (!screen) missing = "the screen was deleted";
        else {
          try { picture = await sketchPicture(row.thread_id!, comment, screen, marks); }
          catch (error) {
            missing = error instanceof BrowserUnavailable ? error.message : `the browser failed (${error instanceof Error ? error.message : String(error)})`;
            bb.log.warn(`No picture for sketch ${comment.id}: ${missing}`);
          }
        }
      }
      const post = (image: string | null, note: string) => bb.sdk.threads.send({
        threadId: row.thread_id!,
        input: [
          { type: "text", text: commentMessage(row, comment, screen, { replies, ...(marks.length ? { picture: image ? { attached: true } : { attached: false, reason: note } } : {}) }), mentions: [] },
          ...(image ? [{ type: "image" as const, url: image }] : []),
        ],
        mode: "queue-if-active",
      });
      // A provider that takes no pictures gets the words alone.
      await post(picture, missing).catch((error: unknown) => {
        if (!picture) throw error;
        bb.log.warn(`Sketch ${comment.id} went without its picture: ${String(error)}`);
        return post(null, "this conversation couldn't take the picture");
      });
      store.markSent(comment.id);
      // Only the replies that were in the message are sent; one saved while the
      // message was being made (the picture can take a while) follows it.
      const included = new Set(replies.map((reply) => reply.id));
      for (const reply of replies) if (reply.author === "user" && reply.sent_at === null) store.markReplySent(reply.id);
      const sent = store.comment(comment.id) ?? comment;
      for (const reply of store.replies(comment.id)) {
        if (included.has(reply.id) || reply.author !== "user" || reply.sent_at !== null) continue;
        try {
          await bb.sdk.threads.send({ threadId: row.thread_id!, input: [{ type: "text", text: replyMessage(row, sent, reply), mentions: [] }], mode: "queue-if-active" });
          store.markReplySent(reply.id);
        } catch (error) { bb.log.warn(`Reply ${reply.id} was saved but couldn't be sent: ${String(error)}`); }
      }
    })().finally(() => sendingComments.delete(comment.id));
    sendingComments.set(comment.id, task);
    return task;
  }

  bb.rpc.register(rpcContract, {
    "designs.getDesign"({ id }) {
      const view = store.view(id);
      return { design: view ? { ...view, review: reviews.state(id) } : null };
    },
    "designs.renameDesign"({ id, name }) {
      if (!store.get(id)) throw new Error("Design not found.");
      const updatedAt = store.rename(id, name.trim(), "editor");
      reviews.userChanged(id);
      changed(id, updatedAt, "editor");
      return { ok: true, updatedAt };
    },
    "designs.deleteDesign"({ id }) {
      reviews.forget(id);
      if (store.delete(id)) changed(id, Date.now(), "app");
      return { ok: true };
    },
    async "designs.addComment"({ designId, screenId, step, selector, elementHtml, elementText, body, send, anchor, elementRole, elementName, marks }) {
      const row = store.get(designId);
      if (!row) throw new Error("Design not found.");
      if (!store.screen(designId, screenId)) throw new Error(`Screen ${screenId} not found.`);
      if (!body && !marks?.length) throw new Error("Write a comment or draw on the screen first.");
      if (send && !row.thread_id) throw new Error("This design has no conversation yet. Start one with Chat, then send the comment.");
      const comment = store.addComment(designId, { screenId, step, selector, elementHtml, elementText, body, anchor, elementRole, elementName, marks });
      reviews.userChanged(designId);
      changed(designId, store.bump(designId, "editor"), "editor");
      if (send) {
        try { await sendToThread(row, comment); }
        catch (error) {
          bb.log.warn(`Comment ${comment.id} was saved but couldn't be sent: ${String(error)}`);
          return { id: comment.id, sent: false };
        }
        changed(designId, store.bump(designId, "editor"), "editor");
      }
      return { id: comment.id, sent: send };
    },
    async "designs.replyComment"({ id, body }) {
      const comment = store.comment(id);
      const row = comment ? store.get(comment.design_id) : null;
      if (!comment || !row) throw new Error("Comment not found.");
      const reply = store.addReply(id, "user", body);
      reviews.userChanged(row.id);
      changed(row.id, store.bump(row.id, "editor"), "editor");
      // The agent already has the comment: the reply follows it. An unsent comment takes its replies when it's sent.
      if (comment.sent_at === null || !row.thread_id) return { id: reply.id, sent: false };
      try {
        await bb.sdk.threads.send({ threadId: row.thread_id, input: [{ type: "text", text: replyMessage(row, comment, reply), mentions: [] }], mode: "queue-if-active" });
        store.markReplySent(reply.id);
        return { id: reply.id, sent: true };
      } catch (error) {
        bb.log.warn(`Reply ${reply.id} was saved but couldn't be sent: ${String(error)}`);
        return { id: reply.id, sent: false };
      }
    },
    "designs.screenVersions"({ designId, screenId }) {
      if (!store.screen(designId, screenId)) throw new Error("Screen not found.");
      return {
        versions: store.versions(designId, screenId).map((version) => ({
          version: version.version,
          createdAt: version.created_at,
          by: version.created_by === "user" ? "user" as const : version.created_by === "agent" ? "agent" as const : "" as const,
          note: version.note,
          viewport: version.viewport,
          url: versionUrl(designId, screenId, version.version),
        })),
      };
    },
    "designs.restoreVersion"({ designId, screenId, version }) {
      if (!store.screen(designId, screenId)) throw new Error("Screen not found.");
      const restored = store.restoreVersion(designId, screenId, version, "editor");
      if (!restored) throw new Error(`Screen ${screenId} has no version ${version}.`);
      reviews.userChanged(designId);
      changed(designId, restored.updatedAt, "editor");
      return { ok: true, version: restored.version };
    },
    "designs.editText"({ designId, screenId, before, after }) {
      const screen = store.screen(designId, screenId);
      if (!screen) throw new Error("Screen not found.");
      const edit = applyTextEdit(screen.html, before, after);
      if (!edit.ok) return edit;
      if (edit.html.length > MAX_SCREEN_CHARS) throw new Error("The screen would be too large.");
      const updatedAt = store.writeScreen(designId, { id: screenId, html: edit.html }, "editor");
      reviews.userChanged(designId);
      changed(designId, updatedAt, "editor");
      return { ok: true };
    },
    async "designs.sendComment"({ id }) {
      const comment = store.comment(id);
      const row = comment ? store.get(comment.design_id) : null;
      if (!comment || !row) throw new Error("Comment not found.");
      if (!row.thread_id) throw new Error("This design has no conversation yet. Start one with Chat, then send the comment.");
      await sendToThread(row, comment);
      reviews.userChanged(row.id);
      changed(row.id, store.bump(row.id, "editor"), "editor");
      return { ok: true };
    },
    "designs.resolveComment"({ id, resolved }) {
      const comment = store.comment(id);
      if (!comment) throw new Error("Comment not found.");
      store.setResolved(id, resolved);
      reviews.userChanged(comment.design_id);
      changed(comment.design_id, store.bump(comment.design_id, "editor"), "editor");
      return { ok: true };
    },
    "designs.deleteComment"({ id }) {
      const comment = store.comment(id);
      if (!comment) return { ok: true };
      store.deleteComment(id);
      reviews.userChanged(comment.design_id);
      changed(comment.design_id, store.bump(comment.design_id, "editor"), "editor");
      return { ok: true };
    },
  });

  /** What an `@design` mention gives the agent: the design's rounds and options. */
  function mentionContext(itemId: string): string {
    const view = store.view(itemId);
    if (!view) throw new Error(`Design ${itemId} not found`);
    const rounds = view.rounds.map((round) => [
      `Round ${round.round}${round.title ? `: ${round.title}` : ""}`,
      ...round.screens.map((screen) => `- ${screen.id} (${screen.viewport})${screen.caption ? `: ${screen.caption}` : ""}`),
    ].join("\n"));
    return [
      `Design "${displayName(view)}" (id ${view.id}, link ${designHref(view.id)}).`,
      rounds.length ? rounds.join("\n\n") : "It has no screens yet.",
      "Read its HTML with pages_read before changing it.",
    ].join("\n\n");
  }

  /** Studio changed or deleted a design: a deleted design's reviews are forgotten. */
  const studioChanged = (id: string) => {
    if (!store.get(id)) reviews.forget(id);
    else reviews.userChanged(id);
    changed(id, store.get(id)?.updated_at ?? Date.now(), "studio");
  };

  // One screen's HTML, for the canvas frames and the reviewer's browser. The
  // URL carries the design's revision, so a cached response never goes stale.
  bb.http.route("GET", `/${ROUTE_SEGMENT}/screen`, (context) => {
    const designId = context.req.query("design") ?? "";
    const screenId = context.req.query("screen") ?? "";
    // An older version, for comparing (versions never change).
    const asked = context.req.query("version");
    if (asked) {
      const version = /^\d{1,9}$/.test(asked) ? store.version(designId, screenId, Number(asked)) : null;
      if (!version) return context.text("Not found", 404);
      return screenResponse({ id: screenId, html: version.html }, context.req.query("download") === "1");
    }
    const screen = store.screen(designId, screenId);
    if (!screen) return context.text("Not found", 404);
    return screenResponse(screen, context.req.query("download") === "1");
  });

  // Export to PDF (src/server/print.ts): every step of a screen, a page each.
  bb.http.route("GET", `/${ROUTE_SEGMENT}/print`, (context) => {
    const designId = context.req.query("design") ?? "";
    const row = store.get(designId);
    const screen = store.screen(designId, context.req.query("screen") ?? "");
    if (!row || !screen) return context.text("Not found", 404);
    const steps = parseSteps(screen.html);
    const url = screenUrl(designId, screen.id, screen.updated_at);
    const frames = steps.length ? steps.map((step) => ({ url: `${url}#${encodeURIComponent(step.id)}`, label: step.label })) : [{ url, label: screen.caption || screen.id }];
    const nonce = randomBytes(16).toString("base64");
    return serveBytes(printPage({ title: `${displayName(row)} ${screen.id}`, ...frameSize(screen.viewport), frames, nonce }), {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": printCsp(nonce),
      "cache-control": "no-store",
    });
  });

  // ---------------------------------------------------------------------
  // Agent tools. The design method itself lives in skills/design/SKILL.md.
  // ---------------------------------------------------------------------

  const notFound = (id: string) => ({ content: [{ type: "text" as const, text: `Design ${id} not found.` }], isError: true });
  const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  const link = (id: string, name: string) => `[${name.replace(/[[\]]/g, "")}](${designHref(id)})`;
  /** The reply card that opens the design in the user's workbench. */
  const card = (id: string) => `Put this line on its own in your reply so the user can open the design beside the chat:\n::design{id="${id}"}`;
  const screenIdSchema = z.string().regex(SCREEN_ID, 'A round number and an option letter, like "1a" or "2b".');

  bb.agents.registerTool({
    name: "design_list",
    description: "List the user's designs (id, name, screen count, last updated). Use when the user refers to an existing design.",
    presentation: { label: { pending: "Listing designs", completed: "Listed designs" } },
    parameters: z.object({}),
    execute() {
      const rows = store.list({ limit: 100 });
      if (!rows.length) return 'No designs yet. Use pages_create type "design" to make one.';
      const counts = store.screenCounts();
      return `Designs:\n${rows.map((row) => `- ${displayName(row)} (id ${row.id}): ${counts.get(row.id) ?? 0} screen(s), updated ${new Date(row.updated_at).toISOString()}, link ${designHref(row.id)}`).join("\n")}`;
    },
  });

  bb.agents.registerTool({
    name: "design_create",
    description: "Create an empty design in the current project and return its id and link. Designs hold UI prototypes or slide decks. Follow the design skill before writing its first screen.",
    instructions: "For UI design work (prototypes, screens, flows) and for slides and slide decks, use the design_* tools and follow the design skill.",
    presentation: { label: { pending: "Creating a design", completed: "Created a design" } },
    parameters: z.object({ name: z.string().min(1).max(200) }),
    execute({ name }, ctx) {
      const row = store.create({ name, projectId: ctx.projectId ?? null, by: "agent" });
      if (ctx.threadId) store.setThread(row.id, ctx.threadId);
      changed(row.id, row.updated_at, "agent");
      if (ctx.threadId) created(row.id, ctx.threadId);
      return `Created design "${name}" (id ${row.id}). Link: ${link(row.id, name)}\n${card(row.id)}`;
    },
  });

  bb.agents.registerTool({
    name: "design_rename",
    description: "Rename a design. Give a new design a short, specific name once you know what it is (\"Forkful onboarding\", not \"Design\").",
    presentation: { label: { pending: "Renaming a design", completed: "Renamed a design" } },
    parameters: z.object({ designId: z.string().min(1), name: z.string().trim().min(1).max(200) }),
    execute({ designId, name }) {
      if (!store.get(designId)) return notFound(designId);
      changed(designId, store.rename(designId, name, "agent"), "agent");
      return `Renamed the design to "${name}".`;
    },
  });

  /** A design read without screenIds inlines the newest round's HTML up to this many characters. */
  const DEFAULT_HTML_CHARS = 12_000;
  /** A design read's part with screens named: whole screens up to this many characters. */
  const SCREENS_PART = 30_000;
  bb.agents.registerTool({
    name: "design_read",
    description: "Read a design: its rounds, each option's id, caption and frame size, and the HTML of the screens you name (or of the newest round when you name none and it is small). Call it before editing so you see the latest version.",
    presentation: { label: { pending: "Reading a design", completed: "Read a design" } },
    parameters: z.object({
      designId: z.string().min(1),
      screenIds: z.array(screenIdSchema).max(12).optional(),
    }),
    execute({ designId, screenIds }) {
      const view = store.view(designId);
      if (!view) return notFound(designId);
      const asked = !!screenIds?.length;
      const wanted = asked ? screenIds! : view.rounds[0]?.screens.map((screen) => screen.id) ?? [];
      const html = Object.fromEntries(wanted.flatMap((id) => {
        const screen = store.screen(designId, id);
        return screen ? [[id, screen.html]] : [];
      }));
      // Without screenIds, the newest round's HTML only when it is small; else the list and how to ask.
      const htmlSize = Object.values(html).reduce((sum, text) => sum + text.length, 0);
      if (!asked && htmlSize > DEFAULT_HTML_CHARS) {
        return [
          JSON.stringify({ design: { ...view, name: displayName(view), link: designHref(view.id) } }, null, 2),
          `The newest round's HTML (${wanted.join(", ")}) is ${htmlSize.toLocaleString("en-US")} characters. Read the screens you need with screenIds.`,
        ].join("\n\n");
      }
      const design = { ...view, name: displayName(view), link: designHref(view.id) };
      const payload = JSON.stringify({ design, html }, null, 2);
      if (payload.length <= SCREENS_PART) return payload;
      // In parts (src/paging.ts): whole screens in the order asked, the rest named in the Next call right after the header.
      const head = JSON.stringify({ design }, null, 2);
      const room = Math.max(SCREENS_PART - head.length, 4_000);
      const shown: Record<string, string> = {};
      let used = 0;
      const found = wanted.filter((id) => id in html);
      let cut: string | null = null;
      // Sizes as the reply carries them: JSON-encoded, with quotes and line breaks escaped.
      const encoded = (text: string) => JSON.stringify(text).length;
      const most = MAX_READ_CHARS - head.length - 1_000;
      for (const id of found) {
        const size = encoded(html[id]!);
        if (Object.keys(shown).length && used + size > room) break;
        if (size > most) {
          let end = Math.floor(html[id]!.length * most / size);
          while (end > 0 && encoded(html[id]!.slice(0, end)) > most) end = Math.floor(end * 0.95);
          shown[id] = html[id]!.slice(0, safeEnd(html[id]!, end));
          cut = id;
          used += encoded(shown[id]!);
          break;
        }
        shown[id] = html[id]!;
        used += size;
      }
      const rest = found.filter((id) => !(id in shown));
      const missing = wanted.filter((id) => !(id in html));
      return [
        head,
        ...(rest.length ? [`(Screens ${Object.keys(shown).join(", ")} of ${found.join(", ")}. Next: ${callText("pages_read", { page: designId, screenIds: rest })}.)`] : []),
        ...(cut ? [`(Screen ${cut} is ${html[cut]!.length.toLocaleString("en-US")} characters, more than one reply holds: it is cut after the first ${shown[cut]!.length.toLocaleString("en-US")}.)`] : []),
        ...(missing.length ? [`(No screen ${missing.join(", ")} in this design.)`] : []),
        JSON.stringify({ html: shown }, null, 2),
      ].join("\n\n");
    },
  });

  bb.agents.registerTool({
    name: "design_write_screen",
    description: 'Create or replace one self-contained HTML screen ("1a", "2b"). For slide decks use viewport "slide" with steps; for multi-step prototypes declare `<meta name="bb-design-steps">` (see design skill).',
    instructions: 'For UI design work (prototypes, screens, flows) and for slides and slide decks, create with pages_create (type "design"), use design_screen, design_review and design_style, and follow the design skill.',
    presentation: { label: { pending: "Writing a screen", completed: "Wrote a screen" } },
    parameters: z.object({
      designId: z.string().min(1),
      screenId: screenIdSchema,
      html: z.string().min(1).max(MAX_SCREEN_CHARS),
      caption: z.string().max(300).optional().describe("Short label above frame"),
      viewport: z.string().optional().describe(`Preset (${VIEWPORT_NAMES.join(", ")}) or "WIDTHxHEIGHT"`),
      roundTitle: z.string().max(200).optional(),
      roundIntro: z.string().max(2000).optional(),
    }),
    execute({ designId, screenId, html, caption, viewport: size, roundTitle, roundIntro }, ctx) {
      const row = store.get(designId);
      if (!row) return notFound(designId);
      const viewport = size === undefined ? undefined : parseViewport(size);
      if (viewport === null) return fail(`"${size}" isn't a frame size. Use a preset (${VIEWPORT_NAMES.join(", ")}) or "WIDTHxHEIGHT" with sides of ${MIN_SIDE}–${MAX_SIDE} px.`);
      // A design written from a thread shows that thread beside its canvas.
      if (!row.thread_id && ctx.threadId) {
        store.setThread(designId, ctx.threadId);
        created(designId, ctx.threadId);
      }
      const existed = store.screen(designId, screenId) !== null;
      let updatedAt = store.writeScreen(designId, { id: screenId, html, caption, viewport }, "agent");
      if (roundTitle !== undefined || roundIntro !== undefined)
        updatedAt = store.setRound(designId, Number(screenId.slice(0, -1)), { title: roundTitle, intro: roundIntro }, "agent");
      changed(designId, updatedAt, "agent");
      const steps = parseSteps(html);
      const unnamed = !row.name.trim() ? `\nThis design has no name yet: give it a short, specific one with design_screen (op: rename).` : "";
      const version = store.screenVersion(designId, screenId);
      return `${existed ? "Replaced" : "Added"} screen ${screenId} in "${displayName(row)}" as version ${version}${existed ? " (the one before is kept; the user can compare and restore versions)" : ""} (${screenText(html).length} characters of text${steps.length ? `, ${steps.length} steps: ${steps.map((step) => `#${step.id}`).join(", ")}` : ""}). The user's open canvas shows it now.${unnamed}\n${card(designId)}`;
    },
  });

  bb.agents.registerTool({
    name: "design_edit_screen",
    description: "Make a targeted change to one screen: replace an exact snippet of its HTML. The snippet must appear exactly once; include enough surrounding markup to make it unique. Prefer this over design_screen (op: write) for small requests, so nothing else changes.",
    presentation: { label: { pending: "Editing a screen", completed: "Edited a screen" } },
    parameters: z.object({
      designId: z.string().min(1),
      screenId: screenIdSchema,
      find: z.string().min(1),
      replace: z.string(),
    }),
    execute({ designId, screenId, find, replace }) {
      const row = store.get(designId);
      if (!row) return notFound(designId);
      const screen = store.screen(designId, screenId);
      if (!screen) return fail(`Screen ${screenId} not found in "${displayName(row)}". Read the design with pages_read.`);
      const first = screen.html.indexOf(find);
      if (first < 0) return fail(`The snippet isn't in screen ${screenId}. Read it again with pages_read; the user or another edit may have changed it.`);
      if (screen.html.indexOf(find, first + 1) >= 0) return fail("The snippet appears more than once. Include more surrounding markup so it matches one place.");
      const html = screen.html.slice(0, first) + replace + screen.html.slice(first + find.length);
      if (html.length > MAX_SCREEN_CHARS) return fail(`The screen would be over ${MAX_SCREEN_CHARS} characters.`);
      const updatedAt = store.writeScreen(designId, { id: screenId, html }, "agent");
      changed(designId, updatedAt, "agent");
      return `Edited screen ${screenId} in "${displayName(row)}": now version ${store.screenVersion(designId, screenId)}, the one before kept. The user's open canvas shows it now.`;
    },
  });

  bb.agents.registerTool({
    name: "design_ask",
    description: "Ask the user up to 12 brief design questions (choice, multi, text, scale 1–5; each gets \"Decide for me\") before designing when key direction is open.",
    presentation: { label: { pending: "Waiting for answers", completed: "Got answers" } },
    parameters: z.object({
      title: z.string().trim().min(1).max(120).optional().describe("Defaults to \"A few questions\"."),
      intro: z.string().max(400).optional().describe("One sentence on why you're asking."),
      questions: z.array(questionSchema).min(1).max(12),
    }),
    async execute({ title, intro, questions }, ctx) {
      if (!ctx.threadId) return fail("Questions need a thread to show in.");
      const ids = questions.map((question) => question.id);
      if (new Set(ids).size !== ids.length) return fail("Each question needs its own id.");
      const form: QuestionForm = { title: title ?? "A few questions", ...(intro ? { intro } : {}), questions };
      const result = await bb.ui.requestInput({
        threadId: ctx.threadId,
        rendererId: QUESTIONS_RENDERER,
        title: form.title,
        payload: form as never,
        // People think about these; give them the longest the host allows.
        timeoutMs: 60 * 60_000,
        presentation: { label: { pending: "Waiting for your answers", completed: "Questions answered" } },
        describeSubmission: (value) => {
          const parsed = answersSchema.safeParse(value);
          return { title: "Questions answered", detail: parsed.success ? summarizeAnswers(form, parsed.data as Answers) : undefined };
        },
      }, { signal: ctx.signal });
      if (result.outcome === "cancelled") return "The user closed the questions without answering. Go ahead with sensible defaults and list the assumptions you made.";
      const parsed = answersSchema.safeParse(result.value);
      if (!parsed.success) return fail("The answers didn't come back in a readable form. Ask again, or go ahead with sensible defaults.");
      return `Questions answered:\n${summarizeAnswers(form, parsed.data as Answers)}\n\nUse these answers; for "you decide", choose well and say what you chose.`;
    },
  });

  bb.agents.registerTool({
    name: "design_ready",
    description: DESIGN_READY_DESCRIPTION,
    presentation: { label: { pending: "Sending for review", completed: "Sent for review" } },
    parameters: z.object({
      designId: z.string().min(1),
      screenIds: z.array(screenIdSchema).max(12).optional().describe("Defaults to the newest round."),
      skipReview: z.boolean().optional(),
      userAsked: z.boolean().optional().describe("Set only when the user's own message asks for another review after review paused."),
    }),
    execute({ designId, screenIds, skipReview, userAsked }, ctx) {
      const view = store.view(designId);
      if (!view) return notFound(designId);
      const ids = screenIds?.length ? screenIds : view.rounds[0]?.screens.map((screen) => screen.id) ?? [];
      const missing = ids.filter((id) => !store.screen(designId, id));
      if (!ids.length) return fail("The design has no screens to review yet.");
      if (missing.length) return fail(`Not in this design: ${missing.join(", ")}.`);
      if (skipReview) return `Marked ready without a review.\n${card(designId)}`;
      if (!ctx.threadId) return fail("A review needs a thread to report back to.");
      const outcome = reviews.request(designId, { screenIds: ids, requesterThreadId: ctx.threadId }, { userAsked });
      if (outcome === "paused") return `Automatic review is paused for this design: the last ${MAX_REVIEWS_IN_A_ROW} reviews in a row found problems. Tell the user plainly what still needs work. Call design_review (op: ready) again only after the user edits or comments on the design, or asks for another review (then pass userAsked).`;
      if (outcome === "disposed") return fail("Studio Design is reloading; call design_review (op: ready) again in a moment.");
      if (outcome === "queued") return `A review of this design is already running. Once it ends, ${ids.join(", ")} are reviewed again as they are then; findings come back only if something needs fixing.\n${card(designId)}`;
      return `Sent ${ids.join(", ")} for review. The reviewer reports back only if something needs fixing, in the design's own thread (the one that made it, which may not be this one); until then, say the work is out for review, not done. Keep your summary short.\n${card(designId)}`;
    },
  });

  bb.agents.registerTool({
    name: "design_comments",
    description: "List the comments the user pinned to spots on a design's screens: each comment's id and pin number, its screen and step, the spot (percent of the frame) and the element under it (role, text, selector, markup), and the note. Open comments only unless includeResolved is set.",
    presentation: { label: { pending: "Reading comments", completed: "Read comments" } },
    parameters: z.object({ designId: z.string().min(1), includeResolved: z.boolean().optional() }),
    execute({ designId, includeResolved }) {
      const row = store.get(designId);
      if (!row) return notFound(designId);
      const comments = store.comments(designId, { includeResolved });
      if (!comments.length) return `"${displayName(row)}" has no ${includeResolved ? "" : "open "}comments.`;
      return comments.map((comment) => [commentMessage(row, comment, store.screen(row.id, comment.screen_id), { replies: store.replies(comment.id) }).split("\n\nChange only")[0], comment.resolved_at ? "(resolved)" : ""].join("\n")).join("\n\n---\n\n");
    },
  });

  bb.agents.registerTool({
    name: "design_resolve_comments",
    description: "Mark comments resolved once you've made the change they asked for. Their pins leave the canvas.",
    presentation: { label: { pending: "Resolving comments", completed: "Resolved comments" } },
    parameters: z.object({ designId: z.string().min(1), commentIds: z.array(z.string().min(1)).min(1).max(100) }),
    execute({ designId, commentIds }) {
      if (!store.get(designId)) return notFound(designId);
      const missing = commentIds.filter((id) => store.comment(id)?.design_id !== designId);
      for (const id of commentIds) if (!missing.includes(id)) store.setResolved(id, true);
      changed(designId, store.bump(designId, "agent"), "agent");
      return missing.length ? `Resolved ${commentIds.length - missing.length}; not in this design: ${missing.join(", ")}.` : `Resolved ${commentIds.length} comment(s).`;
    },
  });

  bb.agents.registerTool({
    name: "design_reply_comment",
    description: "Answer in a comment's thread on the canvas: a question back, or what you changed. The user sees it in the comment's bubble.",
    presentation: { label: { pending: "Replying on a comment", completed: "Replied on a comment" } },
    parameters: z.object({ designId: z.string().min(1), commentId: z.string().min(1), body: z.string().trim().min(1).max(4000) }),
    execute({ designId, commentId, body }) {
      if (!store.get(designId)) return notFound(designId);
      const comment = store.comment(commentId);
      if (!comment || comment.design_id !== designId) return fail(`Comment ${commentId} isn't in this design. List them with design_review (op: comments).`);
      store.addReply(commentId, "agent", body);
      changed(designId, store.bump(designId, "agent"), "agent");
      return `Replied on pin ${comment.pin ?? "?"}. The user sees it in the comment's thread; resolve the comment once its change is made.`;
    },
  });

  /** Captured HTML comes back from the browser in parts this size (a run prints at most ~150 000 characters, escaped). */
  const CAPTURE_PART = 60_000;
  bb.agents.registerTool({
    name: "design_capture_screen",
    description: "Start a screen from a live BB Studio page: load a route of this BB server headless, in the user's theme, and save it as a screen to edit. Kept as the page's rendered HTML and CSS (scripts removed, fonts and pictures inlined) when that fits in a screen; otherwise as a picture of the page.",
    presentation: { label: { pending: "Capturing a page", completed: "Captured a page" } },
    parameters: z.object({
      designId: z.string().min(1),
      screenId: screenIdSchema,
      route: z.string().trim().min(1).max(500).regex(/^\/(?:[^/]|$)/, "A path on this BB server, starting with one slash.").describe('A path on this BB server, as in the address bar: "/plugins/studio/studio/pages"'),
      viewport: z.string().optional().describe(`Preset (${VIEWPORT_NAMES.join(", ")}) or "WIDTHxHEIGHT"; default desktop`),
      colorScheme: z.enum(["dark", "light"]).optional().describe("Default dark."),
      as: z.enum(["html", "image"]).optional().describe("html (default) keeps the page's markup to edit; image keeps a picture."),
      caption: z.string().max(300).optional(),
    }),
    async execute({ designId, screenId, route, viewport: size, colorScheme, as, caption }, ctx) {
      const row = store.get(designId);
      if (!row) return notFound(designId);
      if (!ctx.threadId) return fail("Capturing runs a browser for a thread; call it from one.");
      const viewport = size === undefined ? "desktop" : parseViewport(size);
      if (viewport === null) return fail(`"${size}" isn't a frame size. Use a preset (${VIEWPORT_NAMES.join(", ")}) or "WIDTHxHEIGHT" with sides of ${MIN_SIDE}–${MAX_SIDE} px.`);
      const base = new URL(bb.server.loopbackBaseUrl);
      const url = new URL(route, base);
      if (url.origin !== base.origin) return fail("Only pages of this BB server can be captured.");
      const frame = frameSize(viewport);
      type Captured = { kind: "html"; html: string; left: string[] } | { kind: "image"; html: string; reason: string };
      let captured: Captured;
      try {
        captured = await withBrowser(browser, ctx.threadId, async (run): Promise<Captured> => {
          const first = await run(captureScript({ url: url.href, frame, colorScheme: colorScheme ?? "dark", maxChars: MAX_SCREEN_CHARS }), 100_000);
          const info = lastJson(first.text) as { chars?: number; left?: string[] } | null;
          const chars = typeof info?.chars === "number" ? info.chars : null;
          if (as !== "image" && chars !== null && chars <= MAX_SCREEN_CHARS) {
            let html = "";
            for (let start = 0; start < chars; start += CAPTURE_PART) {
              const part = lastJson((await run(captureChunkScript(start, start + CAPTURE_PART))).text) as { part?: string } | null;
              html += part?.part ?? "";
            }
            if (html.length === chars) return { kind: "html", html, left: info?.left ?? [] };
          }
          const shot = await run(captureShotScript(frame), 45_000);
          const image = shot.images[0];
          if (!image) throw new BrowserUnavailable("the browser took no picture of the page");
          const reason = as === "image" ? "you asked for a picture"
            : chars === null ? "the page couldn't be read as HTML"
            : chars > MAX_SCREEN_CHARS ? `its HTML came to ${chars.toLocaleString("en-US")} characters, over the ${MAX_SCREEN_CHARS.toLocaleString("en-US")} a screen holds`
            : "its HTML didn't come back whole";
          return { kind: "image", html: pictureScreen({ dataUrl: await imageDataUrl(browser, image), route, frame }), reason };
        }, ctx.signal);
      } catch (error) {
        return fail(`Couldn't capture ${route}: ${error instanceof Error ? error.message : String(error)}.`);
      }
      if (captured.html.length > MAX_SCREEN_CHARS) return fail(`The capture of ${route} is too large for a screen, even as a picture. Try a smaller viewport.`);
      if (!row.thread_id) {
        store.setThread(designId, ctx.threadId);
        created(designId, ctx.threadId);
      }
      const updatedAt = store.writeScreen(designId, { id: screenId, html: captured.html, caption: caption ?? `Captured from ${route}`, viewport, note: `Captured from ${route}` }, "agent");
      changed(designId, updatedAt, "agent");
      const how = captured.kind === "html"
        ? `as its rendered HTML and CSS (${captured.html.length.toLocaleString("en-US")} characters; scripts removed${captured.left.length ? `; left out: ${captured.left.join(", ")}` : ""}). Edit it with design_screen (op: edit); read it with pages_read first. Its classes are the app's own, so keep the <style> block at the top.`
        : `as a picture of the page, because ${captured.reason}. Build the new screen beside it (use the "${STUDIO_STYLE_NAME}" style), or capture a smaller viewport for HTML.`;
      return `Captured ${route} at ${frame.width}×${frame.height} (${colorScheme ?? "dark"}) into screen ${screenId}, ${how}\n${card(designId)}`;
    },
  });

  bb.agents.registerTool({
    name: "design_save_style",
    description: "Save or update a named design style (notes + reusable CSS tokens/base rules) for future designs.",
    presentation: { label: { pending: "Saving a style", completed: "Saved a style" } },
    parameters: z.object({
      name: z.string().trim().min(1).max(80).describe('Short name, e.g. "Forkful editorial"'),
      notes: z.string().trim().min(1).max(4000).describe("Fonts, colors, type scale, spacing and rules"),
      css: z.string().trim().min(1).max(MAX_STYLE_CSS).describe("Reusable @import, :root tokens and base rules"),
      designId: z.string().optional(),
      screenId: screenIdSchema.optional(),
    }),
    execute({ name, notes, css, designId, screenId }) {
      if (designId && !store.get(designId)) return notFound(designId);
      const generated = store.style(GENERATED_STYLE_ID);
      if (generated && generated.name.toLowerCase() === name.toLowerCase()) return fail(`"${generated.name}" is made from Studio's theme code at every start, so it can't be changed here. Save under another name.`);
      const existed = store.styles().some((style) => style.id !== GENERATED_STYLE_ID && style.name.toLowerCase() === name.toLowerCase());
      const style = store.saveStyle({ name, notes, css, designId, screenId });
      return `${existed ? "Updated" : "Saved"} the style "${style.name}" (id ${style.id}). Later designs can start from it with design_style (op: list).`;
    },
  });

  bb.agents.registerTool({
    name: "design_styles",
    description: "List the user's saved styles, or read one in full (its notes and CSS) by id. Check before a new design or deck: when there are styles, offer them as a starting point.",
    presentation: { label: { pending: "Reading styles", completed: "Read styles" } },
    parameters: z.object({
      styleId: z.string().optional().describe("Read this style in full."),
      deleteStyleId: z.string().optional().describe("Delete this style. Only when the user asks."),
    }),
    execute({ styleId, deleteStyleId }) {
      if (deleteStyleId) return store.deleteStyle(deleteStyleId) ? "Deleted the style." : fail(`Style ${deleteStyleId} not found.`);
      if (styleId) {
        const style = store.style(styleId);
        if (!style) return fail(`Style ${styleId} not found.`);
        return [`Style "${style.name}" (id ${style.id})${style.source_design_id ? `, from design ${style.source_design_id}${style.source_screen_id ? ` option ${style.source_screen_id}` : ""}` : ""}.`, "", style.notes, "", "```css", style.css, "```"].join("\n");
      }
      const styles = store.styles();
      if (!styles.length) return "No saved styles yet. Save one with design_style (op: save) after the user picks a direction.";
      return `Saved styles:\n${styles.map((style) => `- ${style.name} (id ${style.id}): ${style.notes.split("\n")[0]!.slice(0, 160)}`).join("\n")}\n\nRead one in full with styleId before using it.`;
    },
  });

  // Studio calls bb.agents.configure once, with DESIGN_TOOLS (BB allows one configuration per plugin).

  // `@design` in any composer: the agent gets the design's rounds and its newest screens' text.
  bb.ui.registerMentionProvider(defineItemMention({
    id: "design",
    label: "Designs",
    search({ query }) {
      const q = query.trim().toLowerCase();
      const counts = store.screenCounts();
      return store
        .list({ limit: 50 })
        .filter((row) => !q || displayName(row).toLowerCase().includes(q))
        .map((row) => ({ id: row.id, title: displayName(row), subtitle: `${counts.get(row.id) ?? 0} screens` }));
    },
    resolve: (itemId) => ({ context: mentionContext(itemId) }),
  }));

  // CLI: `bb studio designs …`. A plugin registers one CLI command, and
  // Studio's is `studio`.
  async function cli(argv: string[], ctx: { threadId?: string | null; projectId?: string | null }): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
    const [cmd, ...rest] = argv;
    const missing = (id: string) => ({ exitCode: 1, stderr: `Design ${id} not found\n` });
    switch (cmd) {
      case "list": {
        const rows = store.list();
        if (!rows.length) return { exitCode: 0, stdout: "No designs yet.\n" };
        const counts = store.screenCounts();
        return { exitCode: 0, stdout: `${rows.map((row) => `${row.id}\t${displayName(row)}\t${counts.get(row.id) ?? 0} screens\t${new Date(row.updated_at).toISOString()}`).join("\n")}\n` };
      }
      case "show": {
        const [id] = rest;
        if (!id) return { exitCode: 1, stderr: "usage: bb studio designs show <id>\n" };
        const view = store.view(id);
        if (!view) return missing(id);
        return { exitCode: 0, stdout: `${JSON.stringify({ ...view, name: displayName(view), link: designHref(id), review: reviews.state(id) }, null, 2)}\n` };
      }
      case "html": {
        const [id, screenId] = rest;
        if (!id || !screenId) return { exitCode: 1, stderr: "usage: bb studio designs html <id> <screen>\n" };
        if (!store.get(id)) return missing(id);
        const screen = store.screen(id, screenId);
        if (!screen) return { exitCode: 1, stderr: `Screen ${screenId} not found in ${id}\n` };
        return { exitCode: 0, stdout: screen.html.endsWith("\n") ? screen.html : `${screen.html}\n` };
      }
      case "rename": {
        const [id, ...parts] = rest;
        const name = parts.join(" ").trim();
        if (!id || !name) return { exitCode: 1, stderr: "usage: bb studio designs rename <id> <new-name>\n" };
        if (!store.get(id)) return missing(id);
        changed(id, store.rename(id, name, "cli"), "cli");
        return { exitCode: 0, stdout: `renamed ${id} → ${name}\n` };
      }
      case "delete": {
        const [id] = rest;
        if (!id) return { exitCode: 1, stderr: "usage: bb studio designs delete <id>\n" };
        if (!store.get(id)) return missing(id);
        reviews.forget(id);
        if (store.delete(id)) changed(id, Date.now(), "cli");
        return { exitCode: 0, stdout: `deleted ${id}\n` };
      }
      default:
        void ctx;
        return { exitCode: 1, stderr: `${DESIGNS_USAGE}\n` };
    }
  }

  return {
    store,
    provider: designProvider({ store, changed: studioChanged }),
    // `bb studio backup` / `bb studio restore` (src/design/server/backup.ts).
    backup: designBackupHandlers({
      db,
      store,
      changed: (id, updatedAt) => {
        reviews.forget(id);
        changed(id, updatedAt, "studio");
      },
    }),
    cli,
    dispose: () => {
      reviews.dispose();
      changeBus.dispose();
    },
  };
}
