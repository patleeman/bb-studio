import { studioSchemas } from "../../kit/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bytes, memoryStore } from "../test/db";
import { artifactProvider, artifactText, htmlText } from "./provider";
import type { ArtifactStore, ArtifactWithVersion } from "./store";

function setup() {
  const { store } = memoryStore();
  const changed: string[] = [];
  const handlers = artifactProvider({ store, changed: (id) => void changed.push(id) }) as unknown as Record<string, (input: unknown) => unknown>;
  const call = async (method: string, input: unknown): Promise<any> => handlers[method]!(input);
  const save = (name: string, text: string, extra: Record<string, unknown> = {}) =>
    store.save({ name, mime: "", bytes: bytes(text), projectId: null, by: "agent", ...extra }).artifact;
  return { store, call, changed, save };
}

describe("the Artifacts Studio provider", () => {
  it("keeps text caches within a store and bounds null entries", () => {
    const version = { id: "shared", artifact_id: "art_shared", number: 1, name: "note.txt", mime: "text/plain", size: 4, sha256: "hash", created_at: 1 };
    const artifact = (id: string) => ({
      id: "art_shared", title: "", description: "", project_id: null, source_thread_id: null, source_path: null,
      created_at: 1, updated_at: 1, updated_by: null, archived_at: null, versions: 1,
      version: { ...version, id },
    }) as ArtifactWithVersion;
    const firstStore = { bytes: () => Buffer.from("one") } as unknown as ArtifactStore;
    const secondStore = { bytes: () => Buffer.from("two") } as unknown as ArtifactStore;
    expect(artifactText(firstStore, artifact("shared"))).toBe("one");
    expect(artifactText(secondStore, artifact("shared"))).toBe("two");

    let reads = 0;
    const emptyStore = { bytes: () => { reads++; return null; } } as unknown as ArtifactStore;
    for (let i = 0; i < 10_001; i++) artifactText(emptyStore, artifact(`empty-${i}`));
    artifactText(emptyStore, artifact("empty-0"));
    expect(reads).toBe(10_002);
  });

  it("renames an artifact", async () => {
    const { store, call, changed, save } = setup();
    const source = save("notes.txt", "hello", { title: "Notes" });
    expect(await call("studio_rename", { id: source.id, title: "Meeting notes" })).toEqual({ done: [source.id], failed: [] });
    expect(store.get(source.id)!.title).toBe("Meeting notes");
    expect(changed).toEqual([source.id]);
    expect((await call("studio_rename", { id: "art_missing", title: "X" })).failed).toEqual([{ id: "art_missing", error: "Artifact not found." }]);
  });

  it("duplicates the latest file and exports its original bytes", async () => {
    const { call, save } = setup();
    const source = save("notes.txt", "hello", { title: "Notes" });
    const { item } = await call("studio_duplicate", { id: source.id, projectId: "proj_new" });
    expect(item).toMatchObject({ title: "Notes (copy)", projectId: "proj_new" });
    expect(item.id).not.toBe(source.id);
    const { files } = await call("studio_export", { id: item.id, format: "original" });
    expect(Buffer.from(files[0].data, "base64").toString()).toBe("hello");
  });
  it("describes artifacts, which Studio can't create", async () => {
    const { call } = setup();
    const info = await call("studio_describe", null);
    expect(info).toMatchObject({ pluginId: "artifacts", panel: null, kinds: [{ id: "artifact", create: null, canArchive: true }] });
    expect(studioSchemas(z).info.parse(info)).toBeTruthy();
    await expect(call("studio_create", { kind: "artifact", projectId: null, title: "x" })).rejects.toThrow(/saved from threads/);
  });

  it("lists artifacts with type, size and version facts, and a thumbnail for images", async () => {
    const { call, save } = setup();
    const doc = save("notes.md", "---\n# Launch plan\nShip it", { title: "Plan", projectId: "proj_a" });
    const image = save("chart.png", "PNG");
    const { items } = await call("studio_list", null);
    expect(studioSchemas(z).provider.studio_list.output.parse({ items })).toBeTruthy();
    const byId = Object.fromEntries(items.map((item: { id: string }) => [item.id, item]));
    expect(byId[doc.id]).toMatchObject({
      kind: "artifact",
      title: "Plan",
      projectId: "proj_a",
      updatedBy: "agent",
      preview: "Launch plan",
      facts: [
        { id: "type", value: "Markdown", sort: null },
        { id: "size", value: expect.any(String), sort: 25 },
        { id: "versions", value: "1", sort: 1 },
      ],
      thumbnailUrl: null,
      href: `/plugins/studio/studio/artifacts/${doc.id}`,
      archived: false,
    });
    expect(byId[image.id]).toMatchObject({
      title: "chart.png",
      facts: expect.arrayContaining([{ id: "type", value: "Image", sort: null }]),
      thumbnailUrl: `/api/v1/plugins/studio/http/artifacts/content?artifact=${image.id}&version=${image.version.id}`,
    });
  });

  it("doesn't preview a first line that repeats the title", async () => {
    const { call, save } = setup();
    const doc = save("notes.md", "# Release notes\n\n- Offline sync", { title: "Release notes" });
    const { items } = await call("studio_list", null);
    expect(items.find((item: { id: string }) => item.id === doc.id).preview).toBe("Offline sync");
  });

  it("finds artifacts by description, file name and text", async () => {
    const { call, save } = setup();
    const a = save("a.md", "the quarterly numbers");
    const b = save("budget.csv", "x,y", { description: "Forecast" });
    save("c.png", "quarterly");
    expect(await call("studio_search", { query: "quarterly" })).toEqual({ ids: [a.id], snippets: { [a.id]: "the quarterly numbers" } });
    expect((await call("studio_search", { query: "forecast" })).ids).toEqual([b.id]);
    expect((await call("studio_search", { query: "budget" })).ids).toEqual([b.id]);
  });

  it("moves, archives and deletes, telling listeners each time", async () => {
    const { store, call, changed, save } = setup();
    const a = save("a.md", "a");
    expect(await call("studio_move", { ids: [a.id, "art_missing"], projectId: "proj_b" })).toMatchObject({
      failed: [{ id: "art_missing" }],
    });
    expect(store.get(a.id)?.project_id).toBe("proj_b");
    await call("studio_archive", { ids: [a.id], archived: true });
    expect(store.get(a.id)?.archived_at).not.toBeNull();
    await call("studio_delete", { ids: [a.id] });
    expect(store.get(a.id)).toBeNull();
    expect(changed).toEqual([a.id, a.id, a.id]);
  });

  it("copies text, and says when there's none", async () => {
    const { call, save } = setup();
    const a = save("a.md", "Alpha", { title: "A" });
    const b = save("b.txt", "Beta", { title: "B" });
    const image = save("c.png", "x");
    expect(await call("studio_action", { action: "copy-text", ids: [a.id] })).toEqual({ message: "Text copied", text: "Alpha" });
    expect(await call("studio_action", { action: "copy-text", ids: [a.id, b.id, image.id] })).toEqual({
      message: "Copied text from 2 artifacts",
      text: "## A\n\nAlpha\n\n## B\n\nBeta",
    });
    expect(await call("studio_action", { action: "copy-text", ids: [image.id] })).toMatchObject({ text: null });
  });

  it("evicts only the deleted artifact's versions from the text cache and caches derived preview/htmlText", async () => {
    const { store, call, save } = setup();
    const kept = save("kept.html", "<h1>Title</h1>\n<p>Keep me cached</p>", { title: "Title" });
    const doomed = save("doomed.md", "Goodbye", { title: "Doomed" });
    // Populate cache via list & search.
    await call("studio_list", null);
    await call("studio_search", { query: "cached" });
    // Spy on store.bytes to verify kept stays cached after deleting doomed.
    const originalBytes = store.bytes.bind(store);
    let reads = 0;
    store.bytes = (sha) => { reads++; return originalBytes(sha); };
    await call("studio_delete", { ids: [doomed.id] });
    const { items } = await call("studio_list", null);
    expect(items.find((item: { id: string }) => item.id === kept.id)?.preview).toBe("Keep me cached");
    expect((await call("studio_search", { query: "cached" })).ids).toEqual([kept.id]);
    expect(reads).toBe(0);
  });
});

describe("htmlText", () => {
  it("keeps the words and drops markup, scripts and styles", () => {
    const html = '<style>ul { color: red }</style><ul><li>Offline sync &amp; plans</li></ul><script>track("ul")</script>';
    expect(htmlText(html).replace(/\s+/g, " ").trim()).toBe("Offline sync & plans");
  });
});
