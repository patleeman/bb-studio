// A comment is a thread: the user and the agent reply under it. A sketch is a
// comment with marks: they go to the agent in words, with a picture of the
// screen and the marks when Browser Automation can take one.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { designHost } from "../test/host";
import { commentMessage, replyMessage } from "../server";
import { DesignStore } from "./store";
import type { Mark } from "../sketch";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Sent = { threadId: string; input: Array<{ type: string; text?: string; url?: string }> };
const sentInputs = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map((call) => (call as unknown as [Sent])[0]);

function setup() {
  const host = designHost();
  const store = new DesignStore(host.bb.storage.database());
  const row = store.create({ name: "Inbox", by: "app" });
  store.setThread(row.id, "thr_design");
  store.writeScreen(row.id, { id: "1a", html: '<button id="reply">Reply</button><div id="deposit">Deposit</div>', title: "Inbox" }, "agent");
  const send = vi.fn(async () => ({ delivery: "sent" }) as never);
  host.harness.sdk.stub("threads.send", send);
  return { ...host, store, row, send };
}

const marks: Mark[] = [
  { kind: "arrow", points: [{ x: 73, y: 14 }, { x: 97, y: 2 }], said: 'Arrow from the "Reply" button to the top-right corner (x 934, y 112 → x 1242, y 16)' },
  { kind: "rect", points: [{ x: 22, y: 49 }, { x: 71, y: 58 }], said: 'Box around the "Deposit" row (x 282–909, y 392–464)' },
];
const sketch = { designId: "", screenId: "1a", selector: "#reply", elementHtml: '<button id="reply">Reply</button>', elementText: "Reply", elementRole: "button", anchor: { x: 73, y: 14, elementX: 0.5, elementY: 0.5 }, body: "", marks, send: true };

describe("comment threads", () => {
  it("keeps the user's replies; one on a comment the agent has goes to the agent, one on an unsent comment waits for it", async () => {
    const { harness, store, row, send } = setup();
    try {
      const sentComment = await harness.behavior.callRpc("designs.addComment", { designId: row.id, screenId: "1a", selector: "#reply", elementHtml: "<button>", elementText: "Reply", body: "Make it primary", send: true }) as { id: string };
      const reply = await harness.behavior.callRpc("designs.replyComment", { id: sentComment.id, body: "And bigger" });
      expect(reply).toEqual({ id: expect.any(String), sent: true });
      const replyText = sentInputs(send)[1]!.input[0]!.text!;
      expect(replyText).toContain(`The user replied on comment pin 1 on screen 1a of the design "Inbox" (id ${row.id}, comment ${sentComment.id}):`);
      expect(replyText).toContain("> And bigger");
      expect(replyText).toContain('The comment was: "Make it primary".');

      const quiet = await harness.behavior.callRpc("designs.addComment", { designId: row.id, screenId: "1a", selector: "#deposit", elementHtml: "<div>", elementText: "Deposit", body: "Bold", send: false }) as { id: string };
      expect(await harness.behavior.callRpc("designs.replyComment", { id: quiet.id, body: "Only the amount" })).toMatchObject({ sent: false });
      expect(send).toHaveBeenCalledTimes(2);
      // Sending the comment later takes its replies along.
      await harness.behavior.callRpc("designs.sendComment", { id: quiet.id });
      expect(sentInputs(send)[2]!.input[0]!.text).toContain("Replies so far:\n- The user: Only the amount");
      expect(store.replies(quiet.id)[0]!.sent_at).not.toBeNull();
    } finally { await harness.lifecycle.dispose(); }
  });

  it("lets the agent answer in the thread, which the canvas shows under the comment", async () => {
    const { harness, store, row } = setup();
    try {
      const comment = store.addComment(row.id, { screenId: "1a", selector: "#reply", elementHtml: "", elementText: "", body: "Which blue?" });
      const said = await harness.behavior.callAgentTool("design_reply_comment", { designId: row.id, commentId: comment.id, body: "The accent blue. Changed." }) as string;
      expect(said).toContain("Replied on pin 1");
      expect(store.view(row.id)!.comments[0]!.replies).toEqual([{ id: expect.any(String), author: "agent", body: "The accent blue. Changed.", createdAt: expect.any(Number) }]);
      expect(await harness.behavior.callAgentTool("design_reply_comment", { designId: row.id, commentId: "dcm_nope", body: "x" })).toMatchObject({ isError: true });
      const listed = await harness.behavior.callAgentTool("design_comments", { designId: row.id }) as string;
      expect(listed).toContain("Replies so far:\n- You: The accent blue. Changed.");
    } finally { await harness.lifecycle.dispose(); }
  });

  it("words replies for the agent", () => {
    const comment = { id: "dcm_1", design_id: "d", screen_id: "1a", step: "", selector: "p", element_html: "", element_text: "", body: "", created_at: 1, sent_at: 1, resolved_at: null, pin: 3, x: null, y: null, element_x: null, element_y: null, element_role: "", element_name: "", marks: "" };
    expect(replyMessage({ id: "d", name: "" }, comment, { body: "Yes" })).toContain('The comment was: "a sketch".');
    expect(commentMessage({ id: "d", name: "" }, comment, null)).toContain("(No note: the marks below say it.)");
  });
});

describe("sketches", () => {
  it("saves marks with no note, and refuses a comment with neither", async () => {
    const { harness, store, row } = setup();
    try {
      const saved = await harness.behavior.callRpc("designs.addComment", { ...sketch, designId: row.id, send: false }) as { id: string };
      expect(store.view(row.id)!.comments[0]).toMatchObject({ id: saved.id, body: "", marks });
      await expect(harness.behavior.callRpc("designs.addComment", { ...sketch, designId: row.id, marks: [], send: false })).rejects.toThrow(/Write a comment or draw/);
    } finally { await harness.lifecycle.dispose(); }
  });

  it("sends the marks in words with a picture of the screen and the marks", async () => {
    const { harness, row, send } = setup();
    const dir = mkdtempSync(join(tmpdir(), "sketch-"));
    dirs.push(dir);
    writeFileSync(join(dir, "sketch.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const browser = vi.fn(async ({ method, input }: { method: string; input: Record<string, unknown> }) => {
      if (method === "open") return { session: { id: "ses_1" } };
      if (method === "run") return { text: '{"ok":true}', images: [{ path: join(dir, "sketch.jpg"), mimeType: "image/jpeg", width: 1280, height: 800 }], exitCode: 0, script: input.script };
      return {};
    });
    harness.sdk.stub("plugins.callRpc", browser as never);
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_local" }) as never);
    try {
      expect(await harness.behavior.callRpc("designs.addComment", { ...sketch, designId: row.id })).toMatchObject({ sent: true });
      const [message] = sentInputs(send);
      expect(message!.input[0]!.text).toContain([
        "Marks drawn on the screen (2):",
        '1. Arrow from the "Reply" button to the top-right corner (x 934, y 112 → x 1242, y 16).',
        '2. Box around the "Deposit" row (x 282–909, y 392–464).',
        "A picture of the screen with the marks drawn on it is attached.",
      ].join("\n"));
      expect(message!.input[0]!.text).toMatch(/^Sketch pin 1 on screen 1a "Inbox"/);
      expect(message!.input[1]).toEqual({ type: "image", url: "data:image/jpeg;base64,/9j/2Q==" });
      // The browser ran on this server's machine, for the design's thread, loaded the screen and was closed.
      const calls = browser.mock.calls.map(([call]) => call);
      expect(calls.map((call) => call.method)).toEqual(["open", "run", "close"]);
      expect(calls[0]!.input).toEqual({ threadId: "thr_design", selection: { backend: "local", hostId: "host_local" } });
      expect(String(calls[1]!.input.script)).toContain(`/api/v1/plugins/studio/http/designs/screen?design=${row.id}&screen=1a`);
      expect(String(calls[1]!.input.script)).toContain("page.shot");
    } finally { await harness.lifecycle.dispose(); }
  });

  it("sends a reply saved while the sketch's picture is being made after the sketch, not lost", async () => {
    const { harness, store, row, send } = setup();
    const dir = mkdtempSync(join(tmpdir(), "sketch-"));
    dirs.push(dir);
    writeFileSync(join(dir, "sketch.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_local" }) as never);
    harness.sdk.stub("plugins.callRpc", (async ({ method }: { method: string }) => {
      if (method === "open") return { session: { id: "ses_1" } };
      if (method !== "run") return {};
      // The user replies while the browser is still drawing.
      const comment = store.view(row.id)!.comments[0]!;
      expect(await harness.behavior.callRpc("designs.replyComment", { id: comment.id, body: "Also the footer" })).toMatchObject({ sent: false });
      return { text: "", images: [{ path: join(dir, "sketch.jpg"), mimeType: "image/jpeg" }], exitCode: 0 };
    }) as never);
    try {
      await harness.behavior.callRpc("designs.addComment", { ...sketch, designId: row.id });
      const sent = sentInputs(send);
      expect(sent).toHaveLength(2);
      expect(sent[0]!.input[0]!.text).not.toContain("Also the footer");
      expect(sent[1]!.input[0]!.text).toContain("> Also the footer");
      const comment = store.view(row.id)!.comments[0]!;
      expect(store.replies(comment.id).map((reply) => reply.sent_at !== null)).toEqual([true]);
    } finally { await harness.lifecycle.dispose(); }
  });

  it("says why there's no picture when the browser can't take one, and when the conversation won't take it", async () => {
    const { harness, row, send } = setup();
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_local" }) as never);
    try {
      // designHost's plugin calls fail, as with Browser Automation off.
      await harness.behavior.callRpc("designs.addComment", { ...sketch, designId: row.id });
      expect(sentInputs(send)[0]!.input).toHaveLength(1);
      expect(sentInputs(send)[0]!.input[0]!.text).toMatch(/No picture of the marks: Browser Automation couldn't open a browser \(.*\)\./);

      harness.sdk.stub("plugins.callRpc", (async ({ method }: { method: string }) => method === "open" ? { session: { id: "s" } } : method === "run" ? { text: "", images: [{ path: "/nonexistent/x.jpg", mimeType: "image/jpeg" }], exitCode: 0 } : {}) as never);
      const picky = vi.fn(async (input: Sent) => {
        if (input.input.some((part) => part.type === "image")) throw new Error("This provider takes no images");
        return { delivery: "sent" } as never;
      });
      harness.sdk.stub("threads.send", picky as never);
      await harness.behavior.callRpc("designs.addComment", { ...sketch, designId: row.id });
      // The picture couldn't be read, so it went with words only; the reason is in the text.
      expect(picky).toHaveBeenCalledTimes(1);
      expect((picky.mock.calls[0]![0] as Sent).input[0]!.text).toContain("No picture of the marks: the browser failed");

      // A picture the conversation refuses: sent again with words only, saying so.
      const dir = mkdtempSync(join(tmpdir(), "sketch-"));
      dirs.push(dir);
      writeFileSync(join(dir, "ok.jpg"), Buffer.from([0xff, 0xd8]));
      harness.sdk.stub("plugins.callRpc", (async ({ method }: { method: string }) => method === "open" ? { id: "s" } : method === "run" ? { text: "", images: [{ path: join(dir, "ok.jpg"), mimeType: "image/jpeg" }], exitCode: 0 } : {}) as never);
      await harness.behavior.callRpc("designs.addComment", { ...sketch, designId: row.id });
      expect(picky).toHaveBeenCalledTimes(3);
      expect((picky.mock.calls[1]![0] as Sent).input[1]).toMatchObject({ type: "image" });
      expect((picky.mock.calls[2]![0] as Sent).input).toHaveLength(1);
      expect((picky.mock.calls[2]![0] as Sent).input[0]!.text).toContain("No picture of the marks: this conversation couldn't take the picture.");
    } finally { await harness.lifecycle.dispose(); }
  });
});
