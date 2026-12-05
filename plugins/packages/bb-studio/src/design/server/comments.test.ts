import { designHost } from "../test/host";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { commentMessage } from "../server";
import { withScreenScript } from "./screen-script";
import { DesignStore, MIGRATIONS } from "./store";

function memoryStore() {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return new DesignStore(db);
}

describe("design comments", () => {
  it("lists open comments in the design view, oldest first, and drops resolved ones", () => {
    const store = memoryStore();
    const row = store.create({ name: "Onboarding", by: "app" });
    store.writeScreen(row.id, { id: "1a", html: "<p>Hi</p>" }, "agent");
    const first = store.addComment(row.id, { screenId: "1a", selector: "body > p", elementHtml: "<p>Hi</p>", elementText: "Hi", body: "Warmer" });
    const second = store.addComment(row.id, { screenId: "1a", selector: "body > p", elementHtml: "<p>Hi</p>", elementText: "Hi", body: "Bigger" });
    store.setResolved(first.id, true);
    store.markSent(second.id);
    expect(store.view(row.id)!.comments).toEqual([expect.objectContaining({ id: second.id, body: "Bigger", sent: true })]);
    expect(store.comments(row.id, { includeResolved: true })).toHaveLength(2);
    expect(store.view(row.id)!.resolvedComments).toEqual([expect.objectContaining({ id: first.id, body: "Warmer", resolvedAt: expect.any(Number) })]);
    store.setResolved(first.id, false);
    expect(store.view(row.id)!.resolvedComments).toEqual([]);
    expect(store.view(row.id)!.comments.map((comment) => comment.id)).toEqual([first.id, second.id]);
  });

  it("goes with its design", () => {
    const store = memoryStore();
    const row = store.create({ name: "", by: "app" });
    const comment = store.addComment(row.id, { screenId: "1a", selector: "body", elementHtml: "", elementText: "", body: "x" });
    store.delete(row.id);
    expect(store.comment(comment.id)).toBeNull();
  });

  it("tells the agent the note, the element and how to act on it", () => {
    const store = memoryStore();
    const row = store.create({ name: "Onboarding", by: "app" });
    const comment = store.addComment(row.id, { screenId: "1b", selector: "#cta", elementHtml: '<button id="cta">Go</button>', elementText: "Go", body: "Say Continue\nand make it green" });
    const message = commentMessage(row, comment);
    expect(message).toContain(`Comment pin 1 on screen 1b of the design "Onboarding" (id ${row.id}, comment ${comment.id})`);
    expect(message).toContain("> Say Continue\n> and make it green");
    expect(message).toContain('Where: the "Go" button.');
    expect(message).toContain('```html\n<button id="cta">Go</button>\n```');
    expect(message).toContain(`design_review (op: resolve, commentIds: ["${comment.id}"])`);
  });

  it("tells the agent which pin, on which named screen and step, at which spot on which element", () => {
    const store = memoryStore();
    const row = store.create({ name: "Inbox", by: "app" });
    const html = `<meta name="bb-design-steps" content="list=Thread list; detail=Thread detail"><button id="handoff"><svg></svg><span>Hand off to thread</span></button>`;
    store.writeScreen(row.id, { id: "2a", html, title: "Compact inbox", viewport: "desktop" }, "agent");
    store.addComment(row.id, { screenId: "2a", selector: "h1", elementHtml: "<h1>Inbox</h1>", elementText: "Inbox", body: "first" });
    const comment = store.addComment(row.id, {
      screenId: "2a",
      step: "detail",
      selector: "#handoff",
      elementHtml: '<button id="handoff"><svg></svg><span>Hand off to thread</span></button>',
      elementText: "Hand off to thread",
      elementRole: "button",
      elementName: "",
      anchor: { x: 72.9, y: 34.4, elementX: 0.25, elementY: 0.5 },
      body: "Make this the primary action",
    });
    const message = commentMessage(row, comment, store.screen(row.id, "2a"));
    expect(message.split("\n")).toEqual([
      `Comment pin 2 on screen 2a "Compact inbox", step "detail" (Thread detail) of the design "Inbox" (id ${row.id}, comment ${comment.id}):`,
      "",
      "> Make this the primary action",
      "",
      'Where: the "Hand off to thread" button, at 73% across, 34% down (x 933, y 275 of the 1280×800 frame).',
      'Element: selector `#handoff`, text "Hand off to thread"',
      "```html",
      '<button id="handoff"><svg></svg><span>Hand off to thread</span></button>',
      "```",
      "",
      `Change only what the comment asks, on screen 2a, with design_screen (op: edit). Then resolve it with design_review (op: resolve, commentIds: ["${comment.id}"]). To answer in the comment's thread instead, use design_review (op: reply).`,
    ]);
  });

  it("numbers pins per design, in order, and never reuses a number", () => {
    const store = memoryStore();
    const a = store.create({ name: "A", by: "app" });
    const b = store.create({ name: "B", by: "app" });
    const add = (designId: string) => store.addComment(designId, { screenId: "1a", selector: "p", elementHtml: "", elementText: "", body: "x" });
    const first = add(a.id);
    const second = add(a.id);
    expect([first.pin, second.pin, add(b.id).pin]).toEqual([1, 2, 1]);
    store.setResolved(second.id, true);
    store.deleteComment(first.id);
    const third = add(a.id);
    expect(third.pin).toBe(3);
    // Deleting the highest pin doesn't free its number either.
    store.deleteComment(third.id);
    expect(add(a.id).pin).toBe(4);
    expect(store.view(a.id)!.nextPin).toBe(5);
  });

  it("fences markup that holds backticks and escapes quotes in the element's text", () => {
    const store = memoryStore();
    const row = store.create({ name: 'The "new" inbox', by: "app" });
    const html = '<pre id="code">```js\nrun()\n```</pre>';
    const comment = store.addComment(row.id, { screenId: "1a", selector: "#code", elementHtml: html, elementText: 'Say "hi"', body: "x" });
    const message = commentMessage(row, comment);
    expect(message).toContain('of the design "The \\"new\\" inbox"');
    expect(message).toContain('Element: selector `#code`, text "Say \\"hi\\""');
    expect(message).toContain(`\`\`\`\`html\n${html}\n\`\`\`\``);
  });

  it("drops pixels from the position once the screen is deleted, and words a point low on a long screen", () => {
    const store = memoryStore();
    const row = store.create({ name: "Inbox", by: "app" });
    store.writeScreen(row.id, { id: "1a", html: "<p>x</p>", viewport: "desktop" }, "agent");
    const comment = store.addComment(row.id, { screenId: "1a", selector: "p", elementHtml: "<p>x</p>", elementText: "x", anchor: { x: 50, y: 250, elementX: 0.5, elementY: 0.5 }, body: "x" });
    expect(commentMessage(row, comment, store.screen(row.id, "1a"))).toContain("at 50% across, 2000 px down the page, below the first screenful (x 640, y 2000; the frame is 1280×800).");
    expect(commentMessage(row, comment, null)).toContain('Where: the "x" paragraph, at 50% across, 2.5 screen heights down the page.');
  });

  it("keeps where a pin was dropped and what was under it, for the canvas", () => {
    const store = memoryStore();
    const row = store.create({ name: "", by: "app" });
    store.addComment(row.id, { screenId: "1a", selector: "#go", elementHtml: "<a id=\"go\" href=\"#\">Go</a>", elementText: "Go", elementRole: "link", elementName: "Start", anchor: { x: 10, y: 20.5, elementX: 0.5, elementY: 1 }, body: "x" });
    expect(store.view(row.id)!.comments[0]).toMatchObject({ pin: 1, x: 10, y: 20.5, elementX: 0.5, elementY: 1, elementRole: "link", elementName: "Start", elementTag: "a" });
  });
});

describe("the pin migration", () => {
  it("adds pin columns, numbers existing comments per design in creation order, and leaves them without a point", async () => {
    const { MIGRATIONS: STUDIO } = await import("../../migrations");
    const pins = STUDIO.findIndex((sql) => sql?.includes("ADD COLUMN pin INTEGER"));
    // Appended, never edited in: after the step column, and the store's copy matches.
    expect(pins).toBeGreaterThan(STUDIO.findIndex((sql) => sql?.includes("design_comments ADD COLUMN step")));
    const own = MIGRATIONS.indexOf(STUDIO[pins]!);
    expect(own).toBeGreaterThan(0);

    const db = new Database(":memory:");
    for (const statement of MIGRATIONS.slice(0, own)) db.exec(statement);
    db.exec("INSERT INTO designs (id, name, created_at, updated_at) VALUES ('d1', 'One', 1, 1), ('d2', 'Two', 1, 1)");
    const insert = db.prepare("INSERT INTO design_comments (id, design_id, screen_id, selector, body, created_at, resolved_at) VALUES (?, ?, '1a', 'p', 'x', ?, ?)");
    insert.run("c-late", "d1", 30, null);
    insert.run("c-early", "d1", 10, 20);
    insert.run("c-tie-b", "d1", 20, null);
    insert.run("c-tie-a", "d1", 20, null);
    insert.run("c-other", "d2", 5, null);
    db.exec(STUDIO[pins]!);

    expect(db.prepare("SELECT design_id, next_pin FROM design_pin_counters ORDER BY design_id").all()).toEqual([{ design_id: "d1", next_pin: 5 }, { design_id: "d2", next_pin: 2 }]);
    const rows = db.prepare("SELECT id, pin, x, y, element_x, element_role, element_name FROM design_comments ORDER BY design_id, pin").all();
    expect(rows).toEqual([
      { id: "c-early", pin: 1, x: null, y: null, element_x: null, element_role: "", element_name: "" },
      { id: "c-tie-a", pin: 2, x: null, y: null, element_x: null, element_role: "", element_name: "" },
      { id: "c-tie-b", pin: 3, x: null, y: null, element_x: null, element_role: "", element_name: "" },
      { id: "c-late", pin: 4, x: null, y: null, element_x: null, element_role: "", element_name: "" },
      { id: "c-other", pin: 1, x: null, y: null, element_x: null, element_role: "", element_name: "" },
    ]);
    // Old comments still read, and new ones number on from them.
    for (const statement of MIGRATIONS.slice(own + 1)) db.exec(statement);
    const store = new DesignStore(db);
    const open = store.view("d1")!.comments.map((comment) => ({ id: comment.id, pin: comment.pin, x: comment.x, elementTag: comment.elementTag }));
    expect(open.sort((p, q) => p.pin - q.pin)).toEqual([
      { id: "c-tie-a", pin: 2, x: null, elementTag: "" },
      { id: "c-tie-b", pin: 3, x: null, elementTag: "" },
      { id: "c-late", pin: 4, x: null, elementTag: "" },
    ]);
    expect(store.addComment("d1", { screenId: "1a", selector: "p", elementHtml: "", elementText: "", body: "y" }).pin).toBe(5);
  });
});

describe("the screen script", () => {
  it("goes before </body>, or at the end without one", () => {
    expect(withScreenScript("<html><body><p>x</p></BODY></html>")).toMatch(/<p>x<\/p><style data-bb-design-ui>[\s\S]*<\/style><script data-bb-design-ui>[\s\S]*<\/script><\/BODY><\/html>$/);
    expect(withScreenScript("<p>x</p>")).toMatch(/^<p>x<\/p>\n<style data-bb-design-ui>@media print/);
  });

  it("is plain, parseable JavaScript", () => {
    const script = withScreenScript("").replace(/^\n<style data-bb-design-ui>[^<]*<\/style><script data-bb-design-ui>/, "").replace(/<\/script>$/, "");
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toMatch(/__name|require\(/);
  });
});

describe("prototype steps", () => {
  it("reads the steps a prototype declares, in order", async () => {
    const { parseSteps } = await import("../shared");
    const html = `<head><meta charset="utf-8"><meta content="welcome=Welcome; address = Delivery address ; done=All set=done" name='bb-design-steps'></head>`;
    expect(parseSteps(html)).toEqual([
      { id: "welcome", label: "Welcome" },
      { id: "address", label: "Delivery address" },
      { id: "done", label: "All set=done" },
    ]);
  });

  it("skips bad or repeated ids and screens without the tag", async () => {
    const { parseSteps } = await import("../shared");
    expect(parseSteps(`<meta name="bb-design-steps" content="a b=Bad; ok=Fine; ok=Again; =Empty">`)).toEqual([{ id: "ok", label: "Fine" }]);
    expect(parseSteps("<p>No steps</p>")).toEqual([]);
  });

  it("keeps the step a comment was pinned on", () => {
    const store = memoryStore();
    const row = store.create({ name: "", by: "app" });
    store.addComment(row.id, { screenId: "1a", step: "address", selector: "h1", elementHtml: "", elementText: "", body: "x" });
    expect(store.view(row.id)!.comments[0]).toMatchObject({ screenId: "1a", step: "address" });
  });
});


it("returns a saved comment after failed delivery and retries the same comment once", async () => {
  const { bb, harness } = designHost();
  try {
    const db = bb.storage.database();
    const store = new DesignStore(db);
    const row = store.create({ name: "Review me", by: "app" });
    store.setThread(row.id, "thr_design");
    store.writeScreen(row.id, { id: "1a", html: "<p>Hello</p>" }, "agent");
    const send = vi.fn(async () => { throw new Error("offline"); });
    harness.sdk.stub("threads.send", send);
    const result = await harness.behavior.callRpc("designs.addComment", { designId: row.id, screenId: "1a", selector: "p", elementHtml: "<p>Hello</p>", elementText: "Hello", body: "Change this", send: true }) as { id: string; sent: boolean };
    expect(result).toEqual({ id: expect.any(String), sent: false });
    expect(store.view(row.id)!.comments).toEqual([expect.objectContaining({ id: result.id, sent: false })]);
    expect(harness.realtimeSignals.length).toBeGreaterThan(0);
    harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }) as never);
    await Promise.all([1, 2].map(() => harness.behavior.callRpc("designs.sendComment", { id: result.id })));
    await harness.behavior.callRpc("designs.sendComment", { id: result.id });
    expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(2);
    expect(store.view(row.id)!.comments).toHaveLength(1);
    expect(store.comment(result.id)!.sent_at).not.toBeNull();
  } finally { await harness.lifecycle.dispose(); }
});

it("saves a right-click pin over RPC and sends the agent the pin, the spot and the element", async () => {
  const { bb, harness } = designHost();
  try {
    const store = new DesignStore(bb.storage.database());
    const row = store.create({ name: "Inbox", by: "app" });
    store.setThread(row.id, "thr_design");
    store.writeScreen(row.id, { id: "1a", html: '<button id="handoff">Hand off to thread</button>', title: "Inbox" }, "agent");
    const send = vi.fn(async () => ({ delivery: "sent" }) as never);
    harness.sdk.stub("threads.send", send);
    const result = await harness.behavior.callRpc("designs.addComment", {
      designId: row.id, screenId: "1a", selector: "#handoff", elementHtml: '<button id="handoff">Hand off to thread</button>', elementText: "Hand off to thread",
      elementRole: "button", elementName: "", anchor: { x: 50, y: 25, elementX: 0.5, elementY: 0.5 }, body: "Make it primary", send: true,
    }) as { id: string; sent: boolean };
    expect(result.sent).toBe(true);
    const text = (send.mock.calls[0] as unknown as [{ input: Array<{ text: string }> }])[0].input[0]!.text;
    expect(text).toContain(`Comment pin 1 on screen 1a "Inbox" of the design "Inbox"`);
    expect(text).toContain('Where: the "Hand off to thread" button, at 50% across, 25% down (x 640, y 200 of the 1280×800 frame).');
    expect(store.view(row.id)!.comments[0]).toMatchObject({ pin: 1, x: 50, y: 25, elementX: 0.5, elementRole: "button" });
  } finally { await harness.lifecycle.dispose(); }
});

it("still takes a comment from a client that sends no point", async () => {
  const { bb, harness } = designHost();
  try {
    const store = new DesignStore(bb.storage.database());
    const row = store.create({ name: "", by: "app" });
    store.writeScreen(row.id, { id: "1a", html: "<p>Hi</p>" }, "agent");
    const result = await harness.behavior.callRpc("designs.addComment", { designId: row.id, screenId: "1a", selector: "p", elementHtml: "<p>Hi</p>", elementText: "Hi", body: "x", send: false }) as { id: string };
    expect(store.comment(result.id)).toMatchObject({ pin: 1, x: null, y: null, element_role: "" });
  } finally { await harness.lifecycle.dispose(); }
});
