import { describe, expect, it } from "vitest";
import { migratedSqlDb } from "../test/migrated-db";
import { StudioProjectStore } from "./store";
import { registerProjectTools } from "./tools";

function setupTool() {
  const db = migratedSqlDb();
  const store = new StudioProjectStore({ db });
  let registered: { execute: (input: Record<string, unknown>, ctx: { threadId?: string }) => Promise<string> } | null = null;
  const bb = {
    agents: {
      registerTool: (tool: { execute: (input: Record<string, unknown>, ctx: { threadId?: string }) => Promise<string> }) => {
        registered = tool;
      },
    },
  };
  registerProjectTools(bb as never, { store, botForThread: () => "bot_main" });
  return { store, run: (input: Record<string, unknown>, threadId = "thr_1") => registered!.execute(input, { threadId }) };
}

describe("studio_project agent tool", () => {
  it("supports defaultBotId on create/update and full note CRUD + get output", async () => {
    const { store, run } = setupTool();

    const createdMsg = await run({
      op: "create",
      name: "Launch",
      brief: "Ship the release",
      defaultBotId: "bot_alpha",
    });
    expect(createdMsg).toContain('Created Studio Project "Launch"');

    const [proj] = store.listRows();
    expect(proj?.default_bot_id).toBe("bot_alpha");

    const noteCreateMsg = await run({
      op: "note_create",
      projectId: proj!.id,
      title: "Cut release tag",
      body: "Verify CI green first",
      isTask: true,
      pinned: true,
    });
    expect(noteCreateMsg).toContain('Created task "Cut release tag"');

    const [note] = store.listNotes(proj!.id);
    expect(note).toBeTruthy();

    const getOut = await run({ op: "get", projectId: proj!.id });
    expect(getOut).toContain("Default Bot: bot_alpha");
    expect(getOut).toContain("## Notes & Tasks (1)");
    expect(getOut).toContain("[ ] 📌 Cut release tag");

    const updateNoteMsg = await run({
      op: "note_update",
      noteId: note!.id,
      done: true,
    });
    expect(updateNoteMsg).toContain("[x]");

    await run({ op: "update", projectId: proj!.id, defaultBotId: "bot_beta" });
    expect(store.getRow(proj!.id)?.default_bot_id).toBe("bot_beta");

    const deleteMsg = await run({ op: "note_delete", noteId: note!.id });
    expect(deleteMsg).toContain(`Deleted note ${note!.id}`);
    expect(store.listNotes(proj!.id)).toHaveLength(0);
  });
});
