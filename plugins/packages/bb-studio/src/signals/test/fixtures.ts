// Scratch Signals folders for tests: sources with node scripts, all in a temp dir.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SignalsStore } from "../store";

export function scratchRoot(): string {
  return mkdtempSync(join(tmpdir(), "signals-test-"));
}

/** Writes an executable node script (body is ES module code). */
export function script(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A source folder under root/sources/<id> with its config and scripts. */
export function source(root: string, id: string, config: Record<string, unknown>, scripts: Record<string, string>): string {
  const dir = join(root, "sources", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "source.json"), JSON.stringify(config, null, 2));
  for (const [name, body] of Object.entries(scripts)) script(join(dir, name), body);
  return dir;
}

/** Reads all of stdin as JSON, then calls `fn` (script code). */
export const READ_STDIN = `const readInput = () => new Promise((done) => { let text = ""; process.stdin.on("data", (c) => { text += c; }); process.stdin.on("end", () => done(JSON.parse(text))); });`;

export async function until(check: () => boolean | Promise<boolean>, ms = 8000, label = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * A card held for quiet hours as Signals held them before cards went out at once: such rows may
 * still wait in a store from before, and releaseDue publishes them when their quiet hours end.
 */
export function heldCard(store: SignalsStore, source: string, id: string, card: Record<string, unknown>, releaseAt: number, now: number): void {
  store.insertNew([{ source, kind: "t.card", id, at: 1, from: null, summary: String(card.title), link: null, data: null }], now);
  store.decide(source, id, { result: "card", priority: "normal", owner: null, botId: "bot_main", status: "held", releaseAt, card, note: "Quiet hours" }, now);
}
