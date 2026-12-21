import { test } from "vitest";
import assert from "node:assert/strict";
import { fallbackTitle, generateTitle } from "./titles";

const createdAt = Date.UTC(2026, 8, 30);

test("Talk titles through model-ask and names the recording as caller", async () => {
  const spawns: unknown[] = [];
  const bb = {
    log: { warn: () => {} },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host" }) },
      projects: { list: async () => [{ id: "proj_personal", kind: "personal" }] },
      providers: { list: async () => [{ id: "codex", available: true, reasoningLevels: [{ id: "low" }], capabilities: { permissionModes: ["auto"] } }] },
      threads: {
        spawn: async (input: unknown) => { spawns.push(input); return { id: "thr_tmp" }; },
        wait: async () => ({}),
        output: async () => ({ output: "Product planning" }),
        stop: async () => ({}),
        delete: async () => ({}),
      },
    },
  };
  assert.equal(await generateTitle(bb as never, { transcript: "Discuss product planning", recordingId: "rec_1", createdAt }, new AbortController().signal), "Product planning");
  assert.equal((spawns[0] as { providerId: string }).providerId, "codex");
  assert.match((spawns[0] as { title: string }).title, /talk rec_1$/);
});

test("Talk uses a stable title when no provider is available", async () => {
  const transcript = "Discuss the launch checklist with everyone tomorrow";
  const options = { transcript, recordingId: "rec_2", createdAt };
  const expected = fallbackTitle(transcript, createdAt);
  assert.equal(expected, "Discuss the launch checklist with everyone tomorrow · 2026-09-30");
  const bb = {
    log: { warn: () => {} },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host" }) },
      providers: { list: async () => [] },
    },
  };
  assert.equal(await generateTitle(bb as never, options, new AbortController().signal), expected);
});
