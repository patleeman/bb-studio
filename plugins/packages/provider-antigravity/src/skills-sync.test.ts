import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAntigravityBridgeLineHandler } from "./host.js";
import { syncAntigravitySkillsConfig } from "./skills-sync.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-skills-sync-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("syncAntigravitySkillsConfig", () => {
  it("writes bb-skills.json and inherits it from skills.json without clobbering user entries", () => {
    const configDir = tempDir();
    writeFileSync(
      path.join(configDir, "skills.json"),
      JSON.stringify({ entries: [{ path: "~/my-custom-skills" }] }),
      "utf8",
    );

    const ok = syncAntigravitySkillsConfig(
      [
        {
          path: "/tmp/bb-runtime/global-skills/abc/skills",
          skills: [{ name: "secrets" }, { name: "studio" }],
        },
        {
          path: "/tmp/bb-runtime/empty/skills",
          skills: [],
        },
      ],
      { configDir },
    );

    expect(ok).toBe(true);
    const bbSkills = JSON.parse(
      readFileSync(path.join(configDir, "bb-skills.json"), "utf8"),
    );
    expect(bbSkills).toEqual({
      entries: [
        {
          path: "/tmp/bb-runtime/global-skills/abc/skills",
          include_only: ["secrets", "studio"],
        },
      ],
    });

    const skills = JSON.parse(
      readFileSync(path.join(configDir, "skills.json"), "utf8"),
    );
    expect(skills).toEqual({
      entries: [{ path: "~/my-custom-skills" }],
      inherits: [{ path: "~/.gemini/config/bb-skills.json" }],
    });

    // Second sync does not duplicate the inherit entry.
    syncAntigravitySkillsConfig(
      [{ path: "/tmp/bb-runtime/global-skills/def/skills" }],
      { configDir },
    );
    const skillsAfter = JSON.parse(
      readFileSync(path.join(configDir, "skills.json"), "utf8"),
    );
    expect(skillsAfter.inherits).toEqual([
      { path: "~/.gemini/config/bb-skills.json" },
    ]);
    const bbSkillsAfter = JSON.parse(
      readFileSync(path.join(configDir, "bb-skills.json"), "utf8"),
    );
    expect(bbSkillsAfter).toEqual({
      entries: [{ path: "/tmp/bb-runtime/global-skills/def/skills" }],
    });
  });

  it("intercepts skills/configure in the bridge handler and still forwards to fallback", () => {
    const fallback = vi.fn();
    const syncSkills = vi.fn(() => true);
    const handleLine = createAntigravityBridgeLineHandler({
      fallback,
      syncSkills,
    });

    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "skills/configure",
      params: {
        roots: [
          {
            id: "global",
            path: "/tmp/staged/skills",
            skills: [{ name: "secrets", description: "Request secrets" }],
          },
        ],
      },
    });
    handleLine(line);

    expect(syncSkills).toHaveBeenCalledTimes(1);
    expect(syncSkills).toHaveBeenCalledWith([
      {
        id: "global",
        path: "/tmp/staged/skills",
        skills: [{ name: "secrets", description: "Request secrets" }],
      },
    ]);
    expect(fallback).toHaveBeenCalledWith(line);
  });
});
