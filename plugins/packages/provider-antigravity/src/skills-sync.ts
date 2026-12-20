import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface BridgeSkillRoot {
  path: string;
  skills?: readonly { name: string }[];
}

interface SkillsJsonEntry {
  path: string;
  include_only?: string[];
  exclude?: string[];
}

interface SkillsJsonInherit {
  path: string;
  include_only?: string[];
  exclude?: string[];
}

interface SkillsJsonConfig {
  inherits?: SkillsJsonInherit[];
  entries?: SkillsJsonEntry[];
  [key: string]: unknown;
}

const BB_SKILLS_FILENAME = "bb-skills.json";
const SKILLS_FILENAME = "skills.json";
const BB_SKILLS_INHERIT_PATH = "~/.gemini/config/bb-skills.json";

function writeJsonAtomic(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

function readExistingConfig(filePath: string): SkillsJsonConfig | null {
  try {
    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SkillsJsonConfig;
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {};
    }
    return null;
  }
}

/**
 * Syncs BB's runtime-configured skill roots into Antigravity's native global
 * customization config (`~/.gemini/config/bb-skills.json`, inherited from
 * `~/.gemini/config/skills.json`) so `agy` injects all BB/plugin skills
 * natively into `<skills>` on every turn (surviving conversation compaction).
 */
export function syncAntigravitySkillsConfig(
  roots: readonly BridgeSkillRoot[],
  options?: { configDir?: string; inheritPath?: string },
): boolean {
  try {
    const configDir = options?.configDir ?? path.join(homedir(), ".gemini", "config");
    const bbSkillsPath = path.join(configDir, BB_SKILLS_FILENAME);
    const skillsPath = path.join(configDir, SKILLS_FILENAME);
    const inheritPath = options?.inheritPath ?? BB_SKILLS_INHERIT_PATH;

    const entriesByPath = new Map<string, Set<string> | null>();
    // Preserve existing valid entries from bb-skills.json so concurrent threads/projects
    // on the same host don't clobber each other's <skills> prefix.
    const prevBbSkills = readExistingConfig(bbSkillsPath);
    const prevEntries = Array.isArray(prevBbSkills?.entries) ? prevBbSkills.entries : [];
    for (const raw of prevEntries) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as { path?: unknown; include_only?: unknown };
      const entryPath = typeof entry.path === "string" ? entry.path.trim() : "";
      if (!entryPath || !existsSync(entryPath)) continue;
      if (Array.isArray(entry.include_only)) {
        const names = new Set<string>();
        for (const n of entry.include_only) {
          if (typeof n === "string" && n.trim()) names.add(n.trim());
        }
        if (names.size > 0) entriesByPath.set(entryPath, names);
      } else {
        entriesByPath.set(entryPath, null);
      }
    }

    for (const root of roots) {
      const rootPath = root.path.trim();
      if (!rootPath) continue;
      if (Array.isArray(root.skills)) {
        if (root.skills.length === 0) continue;
        const existing = entriesByPath.get(rootPath);
        if (existing === null) continue;
        const names = existing ?? new Set<string>();
        for (const skill of root.skills) {
          const name = skill.name.trim();
          if (name) names.add(name);
        }
        if (names.size > 0) entriesByPath.set(rootPath, names);
      } else {
        entriesByPath.set(rootPath, null);
      }
    }

    const entries: SkillsJsonEntry[] = [];
    for (const entryPath of [...entriesByPath.keys()].sort()) {
      const names = entriesByPath.get(entryPath) ?? null;
      if (names === null) {
        entries.push({ path: entryPath });
      } else {
        entries.push({
          path: entryPath,
          include_only: [...names].sort(),
        });
      }
    }

    const nextPayload = `${JSON.stringify({ entries }, null, 2)}\n`;
    const prevPayload = existsSync(bbSkillsPath) ? readFileSync(bbSkillsPath, "utf8") : null;
    if (prevPayload !== nextPayload) {
      writeJsonAtomic(bbSkillsPath, { entries });
    }

    const existing = readExistingConfig(skillsPath);
    if (existing === null) {
      // Preserve a malformed user skills.json rather than clobbering it.
      return false;
    }

    const inherits = Array.isArray(existing.inherits) ? [...existing.inherits] : [];
    const hasInherit = inherits.some(
      (item) =>
        item &&
        typeof item === "object" &&
        (item.path === inheritPath || item.path === bbSkillsPath),
    );
    if (!hasInherit) {
      inherits.push({ path: inheritPath });
      writeJsonAtomic(skillsPath, {
        ...existing,
        inherits,
      });
    }
    return true;
  } catch {
    return false;
  }
}
