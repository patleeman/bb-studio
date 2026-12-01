import { readFileSync, writeFileSync } from "node:fs";

const COMPLETE_IMPORT_LINE =
  /^\s*(?:import\b[^;{]*from\s+["'][^"']+["'];?|import\s+(?:type\s+)?\{[^}]*\}\s+from\s+["'][^"']+["'];?|import\s+["'][^"']+["'];?|export\s+(?:\*|\{[^}]*\}|type\s+\{[^}]*\})\s+from\s+["'][^"']+["'];?)\s*$/;
const MULTILINE_IMPORT_START =
  /^\s*(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{\s*$/;
const MULTILINE_IMPORT_END = /^\s*\}\s*from\s+["'][^"']+["'];?\s*$/;
const SPECIFIER_LINE = /^\s*(?:type\s+)?[\w$]+(?:\s+as\s+[\w$]+)?,?\s*$/;

function isBalancedImportBlock(lines) {
  let inBraces = false;
  for (const line of lines) {
    if (line.trim() === "") continue;
    if (inBraces) {
      if (MULTILINE_IMPORT_END.test(line)) inBraces = false;
      else if (!SPECIFIER_LINE.test(line)) return false;
    } else if (COMPLETE_IMPORT_LINE.test(line)) {
      continue;
    } else if (MULTILINE_IMPORT_START.test(line)) {
      inBraces = true;
    } else {
      return false;
    }
  }
  return !inBraces;
}

function resolveImportBlock(ours, base, theirs) {
  if (
    !isBalancedImportBlock(ours) ||
    !isBalancedImportBlock(base) ||
    !isBalancedImportBlock(theirs)
  ) {
    return null;
  }
  const baseSet = new Set(base.map((each) => each.trim()));
  const oursSet = new Set(ours.map((each) => each.trim()));
  const added = theirs.filter(
    (each) =>
      each.trim() !== "" &&
      !baseSet.has(each.trim()) &&
      !oursSet.has(each.trim()),
  );
  // Only hoist complete single-line imports; multi-line `import {` edits or
  // added specifiers must stay as conflict markers rather than emitting
  // orphaned specifiers above `import {`.
  if (!added.every((each) => COMPLETE_IMPORT_LINE.test(each))) {
    return null;
  }
  return [...added, ...ours];
}

export function resolveImportConflicts(text) {
  const lines = text.split("\n");
  const out = [];
  let resolved = 0;
  let unresolved = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.startsWith("<<<<<<< ")) {
      out.push(line);
      continue;
    }
    const ours = [];
    const base = [];
    const theirs = [];
    let section = ours;
    let end = index + 1;
    let sawBase = false;
    for (; end < lines.length; end++) {
      const current = lines[end];
      if (current.startsWith("||||||| ")) {
        section = base;
        sawBase = true;
      } else if (current === "=======") section = theirs;
      else if (current.startsWith(">>>>>>> ")) break;
      else section.push(current);
    }
    const block = lines.slice(index, end + 1);
    const merged =
      sawBase && end < lines.length
        ? resolveImportBlock(ours, base, theirs)
        : null;
    if (merged === null) {
      out.push(...block);
      unresolved++;
      index = end;
      continue;
    }
    out.push(...merged);
    resolved++;
    index = end;
  }
  return { text: out.join("\n"), resolved, unresolved };
}

export function resolveImportConflictsInFile(path) {
  const before = readFileSync(path, "utf8");
  const result = resolveImportConflicts(before);
  if (result.resolved > 0) writeFileSync(path, result.text);
  return result;
}
