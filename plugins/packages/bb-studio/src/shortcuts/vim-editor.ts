// Full-featured Vim Normal + Visual (v / V) editing engine for BB Studio's editors
// (supports both <textarea> and contenteditable / ProseMirror / CodeMirror editors).
//
// Features:
// - Numeric counts (3j, 2w, 4dd, 3x, 5l)
// - Motions: h/j/k/l, w/b/e, 0/^/$, gg/G, %, {/}, f/t/F/T<char> + ; repeat
// - Text objects (Normal & Visual): ciw/diw/yiw/viw, caw/daw/yaw/vaw, ci"/vi"/ci'/ci`/ci(/ci[/ci{
// - Operators: x, X, r<ch>, ~, J, s, S, dd, dw, D, cc, cw, C, yy, yw, p, P, u, . (dot repeat)
// - Named registers ("a.."z, "A.."Z append, "+ clipboard, "0 yank)
// - Visual (v) & Visual-Line (V): y, d/x, c, q/> (quote), ` (code), * (bold), e (quick emoji)
// - sed-style :s/old/new/g, :%s/old/new/g, :'<,'>s/old/new/g replacement

export type EditorVimSubmode = "normal" | "visual" | "visual-line";

export interface EditorVimResult {
  handled: boolean;
  nextMode?: "normal" | "insert" | "visual" | "visual-line";
  /** True when the user pressed `k` on line 1 (signal to step up into the transcript). */
  exitedTop?: boolean;
  /** True when the user pressed `e` in Visual mode to open the quick-emoji bar. */
  triggerEmoji?: boolean;
}

type LastEditAction =
  | { type: "x" | "X" | "~" | "J" | "dd" | "dw" | "D" | "p" | "P"; count: number; reg?: string | null }
  | { type: "r"; count: number; ch: string }
  | { type: "textobj"; op: "d" | "c"; scope: "i" | "a"; obj: string };

let yankRegister = "";
const namedRegisters = new Map<string, string>();
let pendingRegisterSelect = false;
let activeRegister: string | null = null;
let pendingOp: "d" | "c" | "y" | "g" | null = null;
let pendingTextObj: { op: "d" | "c" | "y"; scope: "i" | "a" } | null = null;
let pendingVisualTextObj: "i" | "a" | null = null;
let pendingFind: "f" | "t" | "F" | "T" | null = null;
let pendingReplace = false;
let lastFind: { kind: "f" | "t" | "F" | "T"; ch: string } | null = null;
let lastEdit: LastEditAction | null = null;
let countDigits = "";
let pendingAt = 0;

export function resetEditorVimPending(): void {
  pendingRegisterSelect = false;
  activeRegister = null;
  pendingOp = null;
  pendingTextObj = null;
  pendingVisualTextObj = null;
  pendingFind = null;
  pendingReplace = false;
  countDigits = "";
  pendingAt = 0;
}

export function getEditorVimPendingDisplay(): string {
  const regPart = pendingRegisterSelect ? '"' : activeRegister ? `"${activeRegister}` : "";
  const opPart = pendingReplace
    ? "r"
    : pendingFind
      ? pendingFind
      : pendingTextObj
        ? `${pendingTextObj.op}${pendingTextObj.scope}`
        : pendingVisualTextObj
          ? pendingVisualTextObj
          : pendingOp ?? "";
  return `${regPart}${countDigits}${opPart}`;
}

export function getVimRegister(name?: string): string {
  if (!name || name === '"') return yankRegister;
  return namedRegisters.get(name.toLowerCase()) ?? "";
}

export function listVimRegisters(): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  if (yankRegister) out.push({ name: '"', value: yankRegister });
  for (const [k, v] of namedRegisters.entries()) {
    if (v) out.push({ name: k, value: v });
  }
  return out;
}

function writeRegister(value: string, isYank = false): void {
  yankRegister = value;
  if (isYank) namedRegisters.set("0", value);
  const reg = activeRegister;
  activeRegister = null;
  if (reg && /^[a-z]$/.test(reg)) {
    namedRegisters.set(reg, value);
  } else if (reg && /^[A-Z]$/.test(reg)) {
    const lower = reg.toLowerCase();
    namedRegisters.set(lower, (namedRegisters.get(lower) ?? "") + value);
  }
  if (isYank || reg === "+") {
    void navigator.clipboard?.writeText(value).catch(() => {});
  }
}

function readRegister(): string {
  const reg = activeRegister;
  activeRegister = null;
  if (!reg || reg === '"') return yankRegister;
  if (reg === "+") return yankRegister;
  return namedRegisters.get(reg.toLowerCase()) ?? "";
}

function takeCount(): number {
  const n = countDigits ? Math.min(99, Math.max(1, parseInt(countDigits, 10) || 1)) : 1;
  countDigits = "";
  return n;
}

function isTextarea(el: HTMLElement): el is HTMLTextAreaElement | HTMLInputElement {
  return el.tagName === "TEXTAREA" || el.tagName === "INPUT";
}

function dispatchInput(el: HTMLElement): void {
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

interface TextSnapshot {
  value: string;
  pos: number;
}

const textareaHistory = new WeakMap<HTMLTextAreaElement | HTMLInputElement, { undo: TextSnapshot[]; redo: TextSnapshot[] }>();

export function pushUndoSnapshot(el: HTMLElement | null): void {
  if (!el || !isTextarea(el)) return;
  let hist = textareaHistory.get(el);
  if (!hist) {
    hist = { undo: [], redo: [] };
    textareaHistory.set(el, hist);
  }
  const snap: TextSnapshot = { value: el.value, pos: el.selectionStart ?? 0 };
  const top = hist.undo[hist.undo.length - 1];
  if (!top || top.value !== snap.value) {
    hist.undo.push(snap);
    if (hist.undo.length > 50) hist.undo.shift();
  }
  hist.redo = [];
}

/** Clears stale redo entries when the user types fresh text in Insert mode. */
export function clearEditorRedo(el: HTMLElement | null): void {
  if (!el || !isTextarea(el)) return;
  const hist = textareaHistory.get(el);
  if (hist) hist.redo = [];
}

function setNormalCaret(el: HTMLTextAreaElement | HTMLInputElement, pos: number): void {
  const clamped = Math.max(0, Math.min(el.value.length, pos));
  el.setSelectionRange(clamped, clamped);
}

function applyRawValue(el: HTMLTextAreaElement | HTMLInputElement, value: string, start: number, end = start): void {
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.setSelectionRange(start, end);
  dispatchInput(el);
}

function setNativeValue(el: HTMLTextAreaElement | HTMLInputElement, value: string, start: number, end?: number): void {
  pushUndoSnapshot(el);
  const clamped = Math.max(0, Math.min(value.length, start));
  applyRawValue(el, value, clamped, end ?? clamped);
}

/** Undoes the last Vim edit in a textarea/input. Returns true if an undo step was applied. */
export function undoEditorVim(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (isTextarea(el)) {
    const hist = textareaHistory.get(el);
    const prev = hist?.undo.pop();
    if (!prev) return false;
    hist!.redo.push({ value: el.value, pos: el.selectionStart ?? 0 });
    applyRawValue(el, prev.value, Math.min(prev.pos, prev.value.length));
    return true;
  }
  if (el.isContentEditable) {
    document.execCommand("undo");
    return true;
  }
  return false;
}

/** Redoes the last undone Vim edit in a textarea/input. Returns true if a redo step was applied. */
export function redoEditorVim(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (isTextarea(el)) {
    const hist = textareaHistory.get(el);
    const next = hist?.redo.pop();
    if (!next) return false;
    hist!.undo.push({ value: el.value, pos: el.selectionStart ?? 0 });
    applyRawValue(el, next.value, Math.min(next.pos, next.value.length));
    return true;
  }
  if (el.isContentEditable) {
    document.execCommand("redo");
    return true;
  }
  return false;
}

/** Ensures a collapsed selection when transitioning between Visual/Normal/Insert modes. */
export function collapseBlockCaret(el: HTMLElement | null): void {
  if (!el || !isTextarea(el)) return;
  const pos = el.selectionStart ?? 0;
  el.setSelectionRange(pos, pos);
}

/** Returns the word under the cursor in a textarea/input (used by `*` search). */
export function getWordUnderCursor(el: HTMLElement | null): string {
  if (!el || !isTextarea(el)) return "";
  const range = resolveTextObjectRange(el.value, el.selectionStart ?? 0, "i", "w");
  if (!range) return "";
  return el.value.slice(range.start, range.end).trim();
}

// ---------------------------------------------------------------------------
// Text / motion helpers
// ---------------------------------------------------------------------------

function lineBounds(text: string, pos: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  const nl = text.indexOf("\n", pos);
  const end = nl === -1 ? text.length : nl;
  return { start, end };
}

function nextWordStart(text: string, pos: number): number {
  const len = text.length;
  let i = pos;
  if (i >= len) return len;
  const isWord = (c: string) => /\w/.test(c);
  if (isWord(text[i]!)) {
    while (i < len && isWord(text[i]!)) i++;
  } else if (!/\s/.test(text[i]!)) {
    while (i < len && !isWord(text[i]!) && !/\s/.test(text[i]!)) i++;
  }
  while (i < len && /\s/.test(text[i]!)) i++;
  return Math.min(i, len);
}

function prevWordStart(text: string, pos: number): number {
  let i = Math.max(0, pos - 1);
  const isWord = (c: string) => /\w/.test(c);
  while (i > 0 && /\s/.test(text[i]!)) i--;
  if (i === 0) return 0;
  if (isWord(text[i]!)) {
    while (i > 0 && isWord(text[i - 1]!)) i--;
  } else {
    while (i > 0 && !isWord(text[i - 1]!) && !/\s/.test(text[i - 1]!)) i--;
  }
  return i;
}

function wordEnd(text: string, pos: number): number {
  const len = text.length;
  let i = Math.min(len - 1, pos + 1);
  if (i < 0) return 0;
  const isWord = (c: string) => /\w/.test(c);
  while (i < len - 1 && /\s/.test(text[i]!)) i++;
  if (isWord(text[i]!)) {
    while (i < len - 1 && isWord(text[i + 1]!)) i++;
  } else {
    while (i < len - 1 && !isWord(text[i + 1]!) && !/\s/.test(text[i + 1]!)) i++;
  }
  return Math.min(len, i + 1);
}

function moveVerticalTextarea(text: string, pos: number, delta: -1 | 1, count = 1): { pos: number; hitTop: boolean } {
  let curPos = pos;
  for (let step = 0; step < count; step++) {
    const cur = lineBounds(text, curPos);
    const col = curPos - cur.start;
    if (delta === -1) {
      if (cur.start === 0) return { pos: curPos, hitTop: step === 0 };
      const prev = lineBounds(text, cur.start - 1);
      curPos = Math.min(prev.start + col, prev.end);
    } else {
      if (cur.end >= text.length) return { pos: curPos, hitTop: false };
      const next = lineBounds(text, cur.end + 1);
      curPos = Math.min(next.start + col, next.end);
    }
  }
  return { pos: curPos, hitTop: false };
}

function findCharOnLine(text: string, pos: number, kind: "f" | "t" | "F" | "T", ch: string, count = 1): number | null {
  const { start, end } = lineBounds(text, pos);
  let cur = pos;
  for (let step = 0; step < count; step++) {
    if (kind === "f" || kind === "t") {
      const idx = text.indexOf(ch, cur + 1);
      if (idx === -1 || idx >= end) return null;
      cur = kind === "t" ? Math.max(pos, idx - 1) : idx;
    } else {
      const idx = text.lastIndexOf(ch, Math.max(0, cur - 1));
      if (idx === -1 || idx < start) return null;
      cur = kind === "T" ? Math.min(pos, idx + 1) : idx;
    }
  }
  return cur;
}

const PAIR_MAP: Record<string, [string, string]> = {
  '"': ['"', '"'],
  "'": ["'", "'"],
  "`": ["`", "`"],
  "(": ["(", ")"],
  ")": ["(", ")"],
  "[": ["[", "]"],
  "]": ["[", "]"],
  "{": ["{", "}"],
  "}": ["{", "}"],
};

function resolveTextObjectRange(text: string, pos: number, scope: "i" | "a", obj: string): { start: number; end: number } | null {
  if (obj === "w") {
    if (!text.length) return null;
    const clamped = Math.min(pos, text.length - 1);
    const isWord = (c: string) => /\w/.test(c);
    let s = clamped;
    let e = clamped;
    if (isWord(text[clamped]!)) {
      while (s > 0 && isWord(text[s - 1]!)) s--;
      while (e < text.length && isWord(text[e]!)) e++;
    } else if (/\s/.test(text[clamped]!)) {
      while (s > 0 && /\s/.test(text[s - 1]!)) s--;
      while (e < text.length && /\s/.test(text[e]!)) e++;
    } else {
      while (s > 0 && !isWord(text[s - 1]!) && !/\s/.test(text[s - 1]!)) s--;
      while (e < text.length && !isWord(text[e]!) && !/\s/.test(text[e]!)) e++;
    }
    if (scope === "a") {
      if (e < text.length && text[e] === " ") while (e < text.length && text[e] === " ") e++;
      else if (s > 0 && text[s - 1] === " ") while (s > 0 && text[s - 1] === " ") s--;
    }
    return { start: s, end: e };
  }
  const pair = PAIR_MAP[obj];
  if (!pair) return null;
  const [open, close] = pair;
  if (open === close) {
    // Same delimiter (" ' `): search on current line first, then whole text
    const { start: lineStart, end: lineEnd } = lineBounds(text, pos);
    const left = text.lastIndexOf(open, pos);
    const right = text.indexOf(close, Math.max(pos, left + 1));
    if (left >= lineStart && right !== -1 && right < lineEnd && left < right) {
      return scope === "i" ? { start: left + 1, end: right } : { start: left, end: right + 1 };
    }
    // Or next pair ahead on the same line
    const nextOpen = text.indexOf(open, pos);
    const nextClose = nextOpen !== -1 ? text.indexOf(close, nextOpen + 1) : -1;
    if (nextOpen !== -1 && nextClose !== -1 && nextClose < lineEnd) {
      return scope === "i" ? { start: nextOpen + 1, end: nextClose } : { start: nextOpen, end: nextClose + 1 };
    }
    return null;
  }
  // Balanced pair ( ) [ ] { }
  let depth = 0;
  let left = -1;
  for (let i = pos; i >= 0; i--) {
    if (text[i] === close && i !== pos) depth++;
    else if (text[i] === open) {
      if (depth === 0) { left = i; break; }
      depth--;
    }
  }
  if (left === -1) return null;
  depth = 0;
  let right = -1;
  for (let i = left + 1; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close) {
      if (depth === 0) { right = i; break; }
      depth--;
    }
  }
  if (right === -1) return null;
  return scope === "i" ? { start: left + 1, end: right } : { start: left, end: right + 1 };
}

function quoteText(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.startsWith("> ") ? line : `> ${line}`))
    .join("\n");
}

function wrapCode(text: string): string {
  if (text.includes("\n")) return `\`\`\`\n${text}\n\`\`\``;
  return `\`${text}\``;
}

const BRACKET_PAIRS: Record<string, { match: string; dir: 1 | -1 }> = {
  "(": { match: ")", dir: 1 },
  "[": { match: "]", dir: 1 },
  "{": { match: "}", dir: 1 },
  ")": { match: "(", dir: -1 },
  "]": { match: "[", dir: -1 },
  "}": { match: "{", dir: -1 },
};

function findMatchingBracket(text: string, pos: number): number | null {
  const { end: lineEnd } = lineBounds(text, pos);
  let idx = pos;
  if (!BRACKET_PAIRS[text[idx] ?? ""]) {
    // Vim `%` scans forward on current line to find the next bracket
    let found = -1;
    for (let i = pos; i < lineEnd; i++) {
      if (BRACKET_PAIRS[text[i] ?? ""]) { found = i; break; }
    }
    if (found === -1) return null;
    idx = found;
  }
  const openCh = text[idx]!;
  const info = BRACKET_PAIRS[openCh]!;
  let depth = 0;
  for (let i = idx; i >= 0 && i < text.length; i += info.dir) {
    const c = text[i]!;
    if (c === openCh) depth++;
    else if (c === info.match) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return null;
}

function jumpParagraph(text: string, pos: number, dir: -1 | 1, count = 1): number {
  let cur = pos;
  for (let step = 0; step < count; step++) {
    if (dir === 1) {
      let i = lineBounds(text, cur).end;
      while (i < text.length) {
        const nextStart = i + 1;
        const b = lineBounds(text, nextStart);
        if (text.slice(b.start, b.end).trim() === "") {
          cur = b.start;
          break;
        }
        i = b.end;
      }
      if (i >= text.length) cur = text.length;
    } else {
      let start = lineBounds(text, cur).start;
      let moved = false;
      while (start > 0) {
        const b = lineBounds(text, start - 1);
        if (text.slice(b.start, b.end).trim() === "") {
          cur = b.start;
          moved = true;
          break;
        }
        start = b.start;
      }
      if (!moved) cur = 0;
    }
  }
  return cur;
}

function toggleCaseChar(ch: string): string {
  const upper = ch.toUpperCase();
  const lower = ch.toLowerCase();
  return ch === upper ? lower : upper;
}

function joinLinesAt(el: HTMLTextAreaElement | HTMLInputElement, count: number): void {
  let text = el.value;
  let pos = el.selectionStart ?? 0;
  for (let i = 0; i < count; i++) {
    const { end } = lineBounds(text, pos);
    if (end >= text.length) break;
    const rest = text.slice(end + 1);
    const trimmed = rest.replace(/^[ \t]+/, "");
    const sep = end > 0 && text[end - 1] !== " " && trimmed.length > 0 ? " " : "";
    text = text.slice(0, end) + sep + trimmed;
    pos = end;
  }
  setNativeValue(el, text, pos);
}

function replayLastEditTextarea(el: HTMLTextAreaElement | HTMLInputElement, overrideCount: number | null): EditorVimResult {
  if (!lastEdit) return { handled: true };
  const text = el.value;
  const selStart = el.selectionStart ?? 0;
  const count = overrideCount ?? ("count" in lastEdit ? lastEdit.count : 1);

  switch (lastEdit.type) {
    case "x": {
      if (selStart < text.length) {
        const end = Math.min(text.length, selStart + count);
        writeRegister(text.slice(selStart, end));
        setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
      }
      return { handled: true };
    }
    case "X": {
      if (selStart > 0) {
        const start = Math.max(0, selStart - count);
        writeRegister(text.slice(start, selStart));
        setNativeValue(el, text.slice(0, start) + text.slice(selStart), start);
      }
      return { handled: true };
    }
    case "r": {
      if (selStart < text.length) {
        const end = Math.min(text.length, selStart + count);
        const rep = lastEdit.ch.repeat(end - selStart);
        setNativeValue(el, text.slice(0, selStart) + rep + text.slice(end), Math.min(end - 1, text.length - 1));
      }
      return { handled: true };
    }
    case "~": {
      if (selStart < text.length) {
        const end = Math.min(text.length, selStart + count);
        let toggled = "";
        for (let i = selStart; i < end; i++) toggled += toggleCaseChar(text[i]!);
        setNativeValue(el, text.slice(0, selStart) + toggled + text.slice(end), Math.min(text.length, end));
      }
      return { handled: true };
    }
    case "J": {
      joinLinesAt(el, count);
      return { handled: true };
    }
    case "dd": {
      const first = lineBounds(text, selStart);
      let end = first.end;
      for (let i = 1; i < count && end < text.length; i++) end = lineBounds(text, end + 1).end;
      const cutEnd = end < text.length ? end + 1 : end;
      const cutStart = end === text.length && first.start > 0 ? first.start - 1 : first.start;
      writeRegister(text.slice(first.start, end));
      setNativeValue(el, text.slice(0, cutStart) + text.slice(cutEnd), cutStart);
      return { handled: true };
    }
    case "dw": {
      let end = selStart;
      for (let i = 0; i < count; i++) end = nextWordStart(text, end);
      writeRegister(text.slice(selStart, end));
      setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
      return { handled: true };
    }
    case "D": {
      const { end } = lineBounds(text, selStart);
      writeRegister(text.slice(selStart, end));
      setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
      return { handled: true };
    }
    case "p":
    case "P": {
      const content = lastEdit.reg ? getVimRegister(lastEdit.reg) : yankRegister;
      if (content) {
        const pasted = content.repeat(count);
        const at = lastEdit.type === "p" ? Math.min(text.length, selStart + 1) : selStart;
        setNativeValue(el, text.slice(0, at) + pasted + text.slice(at), at + pasted.length);
      }
      return { handled: true };
    }
    case "textobj": {
      const range = resolveTextObjectRange(text, selStart, lastEdit.scope, lastEdit.obj);
      if (range) {
        writeRegister(text.slice(range.start, range.end));
        setNativeValue(el, text.slice(0, range.start) + text.slice(range.end), range.start);
        return { handled: true, nextMode: lastEdit.op === "c" ? "insert" : "normal" };
      }
      return { handled: true };
    }
  }
}

// ---------------------------------------------------------------------------
// Textarea / Input Vim handler
// ---------------------------------------------------------------------------

function handleTextareaVim(
  el: HTMLTextAreaElement | HTMLInputElement,
  event: KeyboardEvent,
  submode: EditorVimSubmode,
): EditorVimResult {
  const key = event.key;
  const text = el.value;
  const selStart = el.selectionStart ?? 0;
  const selEnd = el.selectionEnd ?? selStart;
  const pos = submode === "normal" ? selStart : (el.selectionDirection === "backward" ? selStart : selEnd);
  const anchor = el.selectionDirection === "backward" ? selEnd : selStart;
  const now = Date.now();
  if ((pendingRegisterSelect || pendingOp || pendingTextObj || pendingVisualTextObj || pendingFind || pendingReplace || countDigits) && now - pendingAt > 1500) {
    resetEditorVimPending();
  }

  // --- Pending register selection ("a.."z, "A.."Z, "+, "0, "") ---
  if (pendingRegisterSelect) {
    pendingRegisterSelect = false;
    if (/^[a-zA-Z0"+]$/.test(key)) {
      activeRegister = key;
      pendingAt = now;
    }
    return { handled: true };
  }

  // --- Pending single-char replace (r<char>) ---
  if (pendingReplace) {
    pendingReplace = false;
    const count = takeCount();
    if (key.length === 1 && selStart < text.length) {
      const end = Math.min(text.length, selStart + count);
      const rep = key.repeat(end - selStart);
      lastEdit = { type: "r", count, ch: key };
      setNativeValue(el, text.slice(0, selStart) + rep + text.slice(end), Math.min(end - 1, text.length - 1));
    }
    return { handled: true };
  }

  // --- Pending Visual text object (viw, va", vi(, etc.) ---
  if (pendingVisualTextObj) {
    const scope = pendingVisualTextObj;
    pendingVisualTextObj = null;
    countDigits = "";
    const range = resolveTextObjectRange(text, selStart, scope, key);
    if (range) {
      el.setSelectionRange(range.start, range.end, "forward");
    }
    return { handled: true };
  }

  // --- Pending f/t/F/T character ---
  if (pendingFind) {
    if (key.length === 1) {
      const kind = pendingFind;
      pendingFind = null;
      const count = takeCount();
      lastFind = { kind, ch: key };
      const target = findCharOnLine(text, pos, kind, key, count);
      if (target !== null) {
        if (submode === "normal") setNormalCaret(el, target);
        else if (target < anchor) el.setSelectionRange(target, anchor, "backward");
        else el.setSelectionRange(anchor, target + 1, "forward");
      }
      return { handled: true };
    }
    return { handled: false };
  }

  // --- Pending text object (ciw, di", yi(, etc.) ---
  if (pendingTextObj) {
    const { op, scope } = pendingTextObj;
    pendingTextObj = null;
    countDigits = "";
    const range = resolveTextObjectRange(text, selStart, scope, key);
    if (range) {
      writeRegister(text.slice(range.start, range.end), op === "y");
      if (op === "y") return { handled: true };
      lastEdit = { type: "textobj", op, scope, obj: key };
      setNativeValue(el, text.slice(0, range.start) + text.slice(range.end), range.start);
      return { handled: true, nextMode: op === "c" ? "insert" : "normal" };
    }
    return { handled: true };
  }

  // --- Pending two-key operator (dd, dw, cc, cw, yy, yw, gg, or ci/ca/di/da/yi/ya) ---
  if (pendingOp) {
    const op = pendingOp;
    if ((op === "d" || op === "c" || op === "y") && (key === "i" || key === "a")) {
      pendingOp = null;
      pendingTextObj = { op, scope: key };
      pendingAt = now;
      return { handled: true };
    }
    pendingOp = null;
    const count = takeCount();
    if (op === "g" && key === "g") {
      setNormalCaret(el, 0);
      return { handled: true };
    }
    if ((op === "d" && key === "d") || (op === "c" && key === "c") || (op === "y" && key === "y")) {
      const first = lineBounds(text, selStart);
      let end = first.end;
      for (let i = 1; i < count && end < text.length; i++) {
        end = lineBounds(text, end + 1).end;
      }
      const cutEnd = end < text.length ? end + 1 : end;
      const cutStart = end === text.length && first.start > 0 ? first.start - 1 : first.start;
      writeRegister(text.slice(first.start, end), op === "y");
      if (op === "y") return { handled: true };
      if (op === "c") {
        setNativeValue(el, text.slice(0, first.start) + text.slice(end), first.start, first.start);
        return { handled: true, nextMode: "insert" };
      }
      lastEdit = { type: "dd", count };
      setNativeValue(el, text.slice(0, cutStart) + text.slice(cutEnd), cutStart);
      return { handled: true };
    }
    if ((op === "d" || op === "c" || op === "y") && (key === "w" || key === "e" || key === "b" || key === "$" || key === "0" || key === "^")) {
      let a = selStart;
      let b = selStart;
      if (key === "w") {
        for (let i = 0; i < count; i++) b = nextWordStart(text, b);
      } else if (key === "e") {
        for (let i = 0; i < count; i++) b = wordEnd(text, b);
      } else if (key === "b") {
        for (let i = 0; i < count; i++) a = prevWordStart(text, a);
      } else if (key === "$") {
        b = lineBounds(text, selStart).end;
      } else {
        a = lineBounds(text, selStart).start;
      }
      writeRegister(text.slice(a, b), op === "y");
      if (op === "y") return { handled: true };
      if (op === "d" && key === "w") lastEdit = { type: "dw", count };
      setNativeValue(el, text.slice(0, a) + text.slice(b), a, op === "c" ? a : undefined);
      return { handled: true, nextMode: op === "c" ? "insert" : "normal" };
    }
    return { handled: true };
  }

  // --- Register prefix (") ---
  if (key === '"') {
    pendingRegisterSelect = true;
    pendingAt = now;
    return { handled: true };
  }

  // --- Numeric count prefix (1-9, or 0 if already accumulating) ---
  if (/^[1-9]$/.test(key) || (key === "0" && countDigits.length > 0)) {
    countDigits += key;
    pendingAt = now;
    return { handled: true };
  }

  // --- Visual / Visual-Line mode ---
  if (submode === "visual" || submode === "visual-line") {
    const a = Math.min(selStart, selEnd);
    const b = Math.max(selStart, selEnd);
    const selected = text.slice(a, b);

    if (key === "y") {
      writeRegister(selected, true);
      el.setSelectionRange(a, a);
      countDigits = "";
      return { handled: true, nextMode: "normal" };
    }
    if (key === "d" || key === "x") {
      writeRegister(selected);
      setNativeValue(el, text.slice(0, a) + text.slice(b), a);
      countDigits = "";
      return { handled: true, nextMode: "normal" };
    }
    if (key === "c") {
      writeRegister(selected);
      setNativeValue(el, text.slice(0, a) + text.slice(b), a);
      countDigits = "";
      return { handled: true, nextMode: "insert" };
    }
    if (key === "~") {
      const toggled = Array.from(selected).map(toggleCaseChar).join("");
      setNativeValue(el, text.slice(0, a) + toggled + text.slice(b), a);
      countDigits = "";
      return { handled: true, nextMode: "normal" };
    }
    if (submode === "visual" && (key === "i" || key === "a")) {
      pendingVisualTextObj = key;
      pendingAt = now;
      return { handled: true };
    }
    if (key === "q" || key === ">") {
      const quoted = quoteText(selected);
      setNativeValue(el, text.slice(0, a) + quoted + text.slice(b), a + quoted.length);
      countDigits = "";
      return { handled: true, nextMode: "normal" };
    }
    if (key === "`") {
      const wrapped = wrapCode(selected);
      setNativeValue(el, text.slice(0, a) + wrapped + text.slice(b), a + wrapped.length);
      countDigits = "";
      return { handled: true, nextMode: "normal" };
    }
    if (key === "*") {
      const wrapped = `**${selected}**`;
      setNativeValue(el, text.slice(0, a) + wrapped + text.slice(b), a + wrapped.length);
      countDigits = "";
      return { handled: true, nextMode: "normal" };
    }
    if (key === "e") {
      countDigits = "";
      return { handled: true, triggerEmoji: true };
    }
    if (key === "f" || key === "t" || key === "F" || key === "T") {
      pendingFind = key;
      pendingAt = now;
      return { handled: true };
    }

    const count = takeCount();
    let nextPos: number | null = null;
    if (key === "h" || key === "ArrowLeft") nextPos = Math.max(0, pos - count);
    else if (key === "l" || key === "ArrowRight") nextPos = Math.min(text.length, pos + count);
    else if (key === "w") { nextPos = pos; for (let i = 0; i < count; i++) nextPos = nextWordStart(text, nextPos); }
    else if (key === "b") { nextPos = pos; for (let i = 0; i < count; i++) nextPos = prevWordStart(text, nextPos); }
    else if (key === "0" || key === "^") nextPos = lineBounds(text, pos).start;
    else if (key === "$") nextPos = lineBounds(text, pos).end;
    else if (key === "j" || key === "ArrowDown") nextPos = moveVerticalTextarea(text, pos, 1, count).pos;
    else if (key === "k" || key === "ArrowUp") nextPos = moveVerticalTextarea(text, pos, -1, count).pos;
    else if (key === "G") nextPos = text.length;
    else if (key === "%") nextPos = findMatchingBracket(text, pos);
    else if (key === "{") nextPos = jumpParagraph(text, pos, -1, count);
    else if (key === "}") nextPos = jumpParagraph(text, pos, 1, count);

    if (nextPos !== null) {
      if (submode === "visual-line") {
        const lo = lineBounds(text, Math.min(anchor, nextPos)).start;
        const hi = lineBounds(text, Math.max(anchor, nextPos)).end;
        el.setSelectionRange(lo, hi, nextPos < anchor ? "backward" : "forward");
      } else if (nextPos === anchor && key === "h" && anchor > 0) {
        // v selects [anchor, anchor+1]; pressing h should extend backward to [anchor-1, anchor+1] instead of collapsing to 0
        el.setSelectionRange(anchor - 1, Math.min(text.length, anchor + 1), "backward");
      } else if (nextPos < anchor) {
        el.setSelectionRange(nextPos, anchor, "backward");
      } else {
        el.setSelectionRange(anchor, nextPos, "forward");
      }
      return { handled: true };
    }
    return { handled: false };
  }

  // --- Normal mode inside composer ---
  if (key === "i") {
    countDigits = "";
    pushUndoSnapshot(el);
    el.setSelectionRange(selStart, selStart);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "a") {
    countDigits = "";
    pushUndoSnapshot(el);
    const next = Math.min(text.length, selStart + 1);
    el.setSelectionRange(next, next);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "I") {
    countDigits = "";
    pushUndoSnapshot(el);
    const { start } = lineBounds(text, selStart);
    el.setSelectionRange(start, start);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "A") {
    countDigits = "";
    pushUndoSnapshot(el);
    const { end } = lineBounds(text, selStart);
    el.setSelectionRange(end, end);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "o") {
    countDigits = "";
    const { end } = lineBounds(text, selStart);
    setNativeValue(el, `${text.slice(0, end)}\n${text.slice(end)}`, end + 1, end + 1);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "O") {
    countDigits = "";
    const { start } = lineBounds(text, selStart);
    setNativeValue(el, `${text.slice(0, start)}\n${text.slice(start)}`, start, start);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "v") {
    countDigits = "";
    const end = Math.min(text.length, selStart + 1);
    el.setSelectionRange(selStart, end, "forward");
    return { handled: true, nextMode: "visual" };
  }
  if (key === "V") {
    countDigits = "";
    const { start, end } = lineBounds(text, selStart);
    el.setSelectionRange(start, end, "forward");
    return { handled: true, nextMode: "visual-line" };
  }

  // Find char on line: f/t/F/T, ; repeat, , reverse repeat
  if (key === "f" || key === "t" || key === "F" || key === "T") {
    pendingFind = key;
    pendingAt = now;
    return { handled: true };
  }
  if ((key === ";" || key === ",") && lastFind) {
    const count = takeCount();
    const kind = key === ";"
      ? lastFind.kind
      : (lastFind.kind === "f" ? "F" : lastFind.kind === "F" ? "f" : lastFind.kind === "t" ? "T" : "t");
    const target = findCharOnLine(text, selStart, kind, lastFind.ch, count);
    if (target !== null) setNormalCaret(el, target);
    return { handled: true };
  }

  // Undo (u)
  if (key === "u") {
    countDigits = "";
    undoEditorVim(el);
    return { handled: true };
  }

  // Dot repeat (.)
  if (key === ".") {
    const override = countDigits ? takeCount() : null;
    return replayLastEditTextarea(el, override);
  }

  // Operators
  if (key === "r") {
    pendingReplace = true;
    pendingAt = now;
    return { handled: true };
  }
  if (key === "~") {
    const count = takeCount();
    if (selStart < text.length) {
      const end = Math.min(text.length, selStart + count);
      let toggled = "";
      for (let i = selStart; i < end; i++) toggled += toggleCaseChar(text[i]!);
      lastEdit = { type: "~", count };
      setNativeValue(el, text.slice(0, selStart) + toggled + text.slice(end), Math.min(text.length, end));
    }
    return { handled: true };
  }
  if (key === "J") {
    const count = takeCount();
    lastEdit = { type: "J", count };
    joinLinesAt(el, count);
    return { handled: true };
  }
  if (key === "x") {
    const count = takeCount();
    if (selStart < text.length) {
      const end = Math.min(text.length, selStart + count);
      writeRegister(text.slice(selStart, end));
      lastEdit = { type: "x", count };
      setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
    }
    return { handled: true };
  }
  if (key === "X") {
    const count = takeCount();
    if (selStart > 0) {
      const start = Math.max(0, selStart - count);
      writeRegister(text.slice(start, selStart));
      lastEdit = { type: "X", count };
      setNativeValue(el, text.slice(0, start) + text.slice(selStart), start);
    }
    return { handled: true };
  }
  if (key === "s") {
    const count = takeCount();
    if (selStart < text.length) {
      const end = Math.min(text.length, selStart + count);
      writeRegister(text.slice(selStart, end));
      setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
    }
    return { handled: true, nextMode: "insert" };
  }
  if (key === "S") {
    countDigits = "";
    const { start, end } = lineBounds(text, selStart);
    writeRegister(text.slice(start, end));
    setNativeValue(el, text.slice(0, start) + text.slice(end), start);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "D") {
    countDigits = "";
    const { end } = lineBounds(text, selStart);
    writeRegister(text.slice(selStart, end));
    lastEdit = { type: "D", count: 1 };
    setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
    return { handled: true };
  }
  if (key === "C") {
    countDigits = "";
    const { end } = lineBounds(text, selStart);
    writeRegister(text.slice(selStart, end));
    setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "p" || key === "P") {
    const count = takeCount();
    const regName = activeRegister;
    const content = readRegister();
    if (content) {
      const pasted = content.repeat(count);
      const at = key === "p" ? Math.min(text.length, selStart + 1) : selStart;
      lastEdit = { type: key, count, reg: regName };
      setNativeValue(el, text.slice(0, at) + pasted + text.slice(at), at + pasted.length);
    }
    return { handled: true };
  }
  if (key === "d" || key === "c" || key === "y" || key === "g") {
    pendingOp = key;
    pendingAt = now;
    return { handled: true };
  }

  // Motions with count (using block caret in Normal mode)
  const count = takeCount();
  if (key === "h" || key === "ArrowLeft") {
    setNormalCaret(el, Math.max(0, selStart - count));
    return { handled: true };
  }
  if (key === "l" || key === "ArrowRight") {
    setNormalCaret(el, Math.min(text.length, selStart + count));
    return { handled: true };
  }
  if (key === "w") {
    let next = selStart;
    for (let i = 0; i < count; i++) next = nextWordStart(text, next);
    setNormalCaret(el, next);
    return { handled: true };
  }
  if (key === "b") {
    let next = selStart;
    for (let i = 0; i < count; i++) next = prevWordStart(text, next);
    setNormalCaret(el, next);
    return { handled: true };
  }
  if (key === "e") {
    let next = selStart;
    for (let i = 0; i < count; i++) next = wordEnd(text, next);
    setNormalCaret(el, next);
    return { handled: true };
  }
  if (key === "0" || key === "^") {
    setNormalCaret(el, lineBounds(text, selStart).start);
    return { handled: true };
  }
  if (key === "$") {
    setNormalCaret(el, lineBounds(text, selStart).end);
    return { handled: true };
  }
  if (key === "G") {
    setNormalCaret(el, text.length);
    return { handled: true };
  }
  if (key === "%") {
    const match = findMatchingBracket(text, selStart);
    if (match !== null) setNormalCaret(el, match);
    return { handled: true };
  }
  if (key === "{") {
    setNormalCaret(el, jumpParagraph(text, selStart, -1, count));
    return { handled: true };
  }
  if (key === "}") {
    setNormalCaret(el, jumpParagraph(text, selStart, 1, count));
    return { handled: true };
  }
  if (key === "j" || key === "ArrowDown") {
    const moved = moveVerticalTextarea(text, selStart, 1, count);
    setNormalCaret(el, moved.pos);
    return { handled: true };
  }
  if (key === "k" || key === "ArrowUp") {
    const moved = moveVerticalTextarea(text, selStart, -1, count);
    if (moved.hitTop) return { handled: true, exitedTop: true };
    setNormalCaret(el, moved.pos);
    return { handled: true };
  }

  return { handled: false };
}

// ---------------------------------------------------------------------------
// ContentEditable (ProseMirror / TipTap) Vim handler
// ---------------------------------------------------------------------------

type SelWithModify = Selection & {
  modify?: (alter: "move" | "extend", direction: "forward" | "backward", granularity: "character" | "word" | "line" | "lineboundary" | "documentboundary") => void;
};

let syntheticVimKeyDepth = 0;

/** True while Vim itself is dispatching a synthetic key (e.g. Enter for `o`/`O` in ProseMirror/BlockNote). */
export function isSyntheticVimKey(): boolean {
  return syntheticVimKeyDepth > 0;
}

function insertParagraphInContentEditable(el: HTMLElement): void {
  // ProseMirror / BlockNote ignore `execCommand("insertParagraph")` and listen for Enter `keydown` directly.
  const enterEv = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  });
  syntheticVimKeyDepth++;
  try {
    el.dispatchEvent(enterEv);
  } finally {
    syntheticVimKeyDepth--;
  }
  if (!enterEv.defaultPrevented && typeof document.execCommand === "function") {
    document.execCommand("insertParagraph");
  }
}

function handleContentEditableVim(
  el: HTMLElement,
  event: KeyboardEvent,
  submode: EditorVimSubmode,
  allowExitTop = true,
): EditorVimResult {
  const sel = window.getSelection() as SelWithModify | null;
  if (!sel || typeof sel.modify !== "function") return { handled: false };
  const key = event.key;
  const alter: "move" | "extend" = submode === "normal" ? "move" : "extend";
  const now = Date.now();
  if ((pendingRegisterSelect || pendingOp || pendingTextObj || pendingReplace || countDigits) && now - pendingAt > 1500) {
    resetEditorVimPending();
  }

  if (pendingRegisterSelect) {
    pendingRegisterSelect = false;
    if (/^[a-zA-Z0"+]$/.test(key)) {
      activeRegister = key;
      pendingAt = now;
    }
    return { handled: true };
  }

  if (pendingReplace) {
    pendingReplace = false;
    const count = takeCount();
    if (key.length === 1) {
      for (let i = 0; i < count; i++) sel.modify("extend", "forward", "character");
      document.execCommand("insertText", false, key.repeat(count));
    }
    return { handled: true };
  }

  if (pendingTextObj) {
    const { op } = pendingTextObj;
    pendingTextObj = null;
    countDigits = "";
    if (key === "w") {
      sel.modify("move", "backward", "word");
      sel.modify("extend", "forward", "word");
      writeRegister(sel.toString(), op === "y");
      if (op === "y") { sel.collapseToStart(); return { handled: true }; }
      document.execCommand("delete");
      return { handled: true, nextMode: op === "c" ? "insert" : "normal" };
    }
    return { handled: true };
  }

  if (pendingOp) {
    const op = pendingOp;
    if ((op === "d" || op === "c" || op === "y") && (key === "i" || key === "a")) {
      pendingOp = null;
      pendingTextObj = { op, scope: key };
      pendingAt = now;
      return { handled: true };
    }
    pendingOp = null;
    const count = takeCount();
    if (op === "g" && key === "g") {
      sel.modify("move", "backward", "documentboundary");
      return { handled: true };
    }
    if ((op === "d" && key === "d") || (op === "c" && key === "c") || (op === "y" && key === "y")) {
      sel.modify("move", "backward", "lineboundary");
      for (let i = 0; i < count; i++) sel.modify("extend", "forward", "lineboundary");
      writeRegister(sel.toString(), op === "y");
      if (op === "y") { sel.collapseToStart(); return { handled: true }; }
      document.execCommand("delete");
      return { handled: true, nextMode: op === "c" ? "insert" : "normal" };
    }
    if ((op === "d" || op === "c" || op === "y") && key === "w") {
      for (let i = 0; i < count; i++) sel.modify("extend", "forward", "word");
      writeRegister(sel.toString(), op === "y");
      if (op === "y") { sel.collapseToStart(); return { handled: true }; }
      document.execCommand("delete");
      return { handled: true, nextMode: op === "c" ? "insert" : "normal" };
    }
    return { handled: true };
  }

  if (key === '"') {
    pendingRegisterSelect = true;
    pendingAt = now;
    return { handled: true };
  }

  if (/^[1-9]$/.test(key) || (key === "0" && countDigits.length > 0)) {
    countDigits += key;
    pendingAt = now;
    return { handled: true };
  }

  if (submode === "visual" || submode === "visual-line") {
    const selected = sel.toString();
    if (key === "y") {
      writeRegister(selected, true);
      sel.collapseToStart();
      return { handled: true, nextMode: "normal" };
    }
    if (key === "d" || key === "x") {
      writeRegister(selected);
      document.execCommand("delete");
      return { handled: true, nextMode: "normal" };
    }
    if (key === "c") {
      writeRegister(selected);
      document.execCommand("delete");
      return { handled: true, nextMode: "insert" };
    }
    if (key === "~") {
      document.execCommand("insertText", false, Array.from(selected).map(toggleCaseChar).join(""));
      return { handled: true, nextMode: "normal" };
    }
    if (key === "q" || key === ">") {
      document.execCommand("insertText", false, quoteText(selected));
      return { handled: true, nextMode: "normal" };
    }
    if (key === "`") {
      document.execCommand("insertText", false, wrapCode(selected));
      return { handled: true, nextMode: "normal" };
    }
    if (key === "*") {
      document.execCommand("insertText", false, `**${selected}**`);
      return { handled: true, nextMode: "normal" };
    }
    if (key === "e") {
      return { handled: true, triggerEmoji: true };
    }
  } else {
    if (key === "i") { countDigits = ""; return { handled: true, nextMode: "insert" }; }
    if (key === "a") { countDigits = ""; sel.modify("move", "forward", "character"); return { handled: true, nextMode: "insert" }; }
    if (key === "I") { countDigits = ""; sel.modify("move", "backward", "lineboundary"); return { handled: true, nextMode: "insert" }; }
    if (key === "A") { countDigits = ""; sel.modify("move", "forward", "lineboundary"); return { handled: true, nextMode: "insert" }; }
    if (key === "o") {
      countDigits = "";
      sel.modify("move", "forward", "lineboundary");
      insertParagraphInContentEditable(el);
      return { handled: true, nextMode: "insert" };
    }
    if (key === "O") {
      countDigits = "";
      sel.modify("move", "backward", "lineboundary");
      insertParagraphInContentEditable(el);
      sel.modify("move", "backward", "line");
      return { handled: true, nextMode: "insert" };
    }
    if (key === "v") { countDigits = ""; sel.modify("extend", "forward", "character"); return { handled: true, nextMode: "visual" }; }
    if (key === "V") {
      countDigits = "";
      sel.modify("move", "backward", "lineboundary");
      sel.modify("extend", "forward", "lineboundary");
      return { handled: true, nextMode: "visual-line" };
    }
    if (key === "r") {
      pendingReplace = true;
      pendingAt = now;
      return { handled: true };
    }
    if (key === "~") {
      const count = takeCount();
      for (let i = 0; i < count; i++) sel.modify("extend", "forward", "character");
      const s = sel.toString();
      if (s) document.execCommand("insertText", false, Array.from(s).map(toggleCaseChar).join(""));
      return { handled: true };
    }
    if (key === "x" || key === "X") {
      const count = takeCount();
      for (let i = 0; i < count; i++) sel.modify("extend", key === "x" ? "forward" : "backward", "character");
      writeRegister(sel.toString());
      document.execCommand("delete");
      return { handled: true };
    }
    if (key === "s") {
      const count = takeCount();
      for (let i = 0; i < count; i++) sel.modify("extend", "forward", "character");
      writeRegister(sel.toString());
      document.execCommand("delete");
      return { handled: true, nextMode: "insert" };
    }
    if (key === "D" || key === "C") {
      countDigits = "";
      sel.modify("extend", "forward", "lineboundary");
      writeRegister(sel.toString());
      document.execCommand("delete");
      return { handled: true, nextMode: key === "C" ? "insert" : "normal" };
    }
    if (key === "u") {
      countDigits = "";
      document.execCommand("undo");
      return { handled: true };
    }
    if (key === "p" || key === "P") {
      const count = takeCount();
      const content = readRegister();
      if (content) document.execCommand("insertText", false, content.repeat(count));
      return { handled: true };
    }
    if (key === "d" || key === "c" || key === "y" || key === "g") {
      pendingOp = key;
      pendingAt = now;
      return { handled: true };
    }
  }

  const count = takeCount();
  if (key === "h" || key === "ArrowLeft") { for (let i = 0; i < count; i++) sel.modify(alter, "backward", "character"); return { handled: true }; }
  if (key === "l" || key === "ArrowRight") { for (let i = 0; i < count; i++) sel.modify(alter, "forward", "character"); return { handled: true }; }
  if (key === "w" || key === "e") { for (let i = 0; i < count; i++) sel.modify(alter, "forward", "word"); return { handled: true }; }
  if (key === "b") { for (let i = 0; i < count; i++) sel.modify(alter, "backward", "word"); return { handled: true }; }
  if (key === "0" || key === "^") { sel.modify(alter, "backward", "lineboundary"); return { handled: true }; }
  if (key === "$") { sel.modify(alter, "forward", "lineboundary"); return { handled: true }; }
  if (key === "G") { sel.modify(alter, "forward", "documentboundary"); return { handled: true }; }
  if (key === "j" || key === "ArrowDown") { for (let i = 0; i < count; i++) sel.modify(alter, "forward", "line"); return { handled: true }; }
  if (key === "k" || key === "ArrowUp") {
    const beforeRange = sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
    for (let i = 0; i < count; i++) sel.modify(alter, "backward", "line");
    if (
      allowExitTop &&
      submode === "normal" &&
      beforeRange &&
      sel.rangeCount > 0 &&
      beforeRange.startContainer === sel.getRangeAt(0).startContainer &&
      beforeRange.startOffset === sel.getRangeAt(0).startOffset
    ) {
      el.blur();
      return { handled: true, exitedTop: true };
    }
    return { handled: true };
  }

  return { handled: false };
}

/** Handles a keydown event while Vim Normal or Visual mode is active inside the composer or Page editor element. */
export function handleEditorVimKey(
  el: HTMLElement,
  event: KeyboardEvent,
  submode: EditorVimSubmode,
  options?: { allowExitTop?: boolean },
): EditorVimResult {
  if (isTextarea(el)) return handleTextareaVim(el, event, submode);
  if (el.isContentEditable) return handleContentEditableVim(el, event, submode, options?.allowExitTop ?? true);
  return { handled: false };
}

/** Wraps/inserts an emoji into the currently focused composer selection. */
export function insertEmojiAtComposerSelection(el: HTMLElement, emoji: string): void {
  if (isTextarea(el)) {
    const text = el.value;
    const a = el.selectionStart ?? text.length;
    const b = el.selectionEnd ?? a;
    const prefix = a === b ? emoji : `${emoji} ${text.slice(a, b)}`;
    setNativeValue(el, text.slice(0, a) + prefix + text.slice(b), a + prefix.length);
    return;
  }
  if (el.isContentEditable) {
    const sel = window.getSelection();
    const selected = sel?.toString() ?? "";
    document.execCommand("insertText", false, selected ? `${emoji} ${selected}` : emoji);
  }
}

/** Inserts text at the end (or current selection) of the composer — used for quoting transcript messages. */
export function appendTextToComposer(el: HTMLElement, snippet: string): void {
  if (isTextarea(el)) {
    const base = el.value;
    const sep = base.length > 0 && !base.endsWith("\n") ? "\n\n" : "";
    const next = `${base}${sep}${snippet}\n`;
    setNativeValue(el, next, next.length);
    return;
  }
  if (el.isContentEditable) {
    el.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const base = el.textContent ?? "";
    const sep = base.length > 0 && !base.endsWith("\n") ? "\n\n" : "";
    document.execCommand("insertText", false, `${sep}${snippet}\n`);
  }
}

/**
 * Applies a sed-style substitution (`s/old/new/g`, `%s/old/new/gi`, `'<,'>s/old/new/g`)
 * to the composer. Supports arbitrary single-char delimiters (`s#a#b#g`).
 */
export function applySedReplace(el: HTMLElement, command: string): { ok: true; count: number } | { ok: false; error: string } {
  const match = command.trim().match(/^(?:%|'<,'>)?s([^\w\s])([\s\S]*)$/);
  if (!match) return { ok: false, error: "Invalid :s syntax (use :s/old/new/g)" };
  const delim = match[1]!;
  const rest = match[2]!;
  // Split on unescaped delimiter
  const parts: string[] = [];
  let buf = "";
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (ch === "\\" && i + 1 < rest.length && rest[i + 1] === delim) {
      buf += delim;
      i++;
    } else if (ch === delim) {
      parts.push(buf);
      buf = "";
    } else {
      buf += ch;
    }
  }
  parts.push(buf);
  if (parts.length < 2) return { ok: false, error: "Invalid :s syntax (use :s/old/new/g)" };
  const [pattern, replacement, rawFlags = ""] = parts;
  if (!pattern) return { ok: false, error: "Empty search pattern" };
  const flags = rawFlags.replace(/[^gim]/g, "");
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, flags);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid regex" };
  }

  let count = 0;
  const replaceWithCount = (source: string) =>
    source.replace(regex, (...args) => {
      count++;
      // Support $1..$9 and & in replacement
      const fullMatch = args[0] as string;
      return replacement!
        .replace(/\\&/g, "\u0000")
        .replace(/&/g, fullMatch)
        .replace(/\u0000/g, "&");
    });

  if (isTextarea(el)) {
    const trimmedCmd = command.trim();
    const isVisual = trimmedCmd.startsWith("'<,'>");
    const isGlobal = trimmedCmd.startsWith("%");
    let a = 0;
    let b = el.value.length;
    if (isVisual) {
      a = Math.min(el.selectionStart ?? 0, el.selectionEnd ?? 0);
      b = Math.max(el.selectionStart ?? 0, el.selectionEnd ?? 0);
    } else if (!isGlobal) {
      const bounds = lineBounds(el.value, el.selectionStart ?? 0);
      a = bounds.start;
      b = bounds.end;
    }
    const target = el.value.slice(a, b);
    const replaced = replaceWithCount(target);
    if (count > 0) {
      setNativeValue(el, el.value.slice(0, a) + replaced + el.value.slice(b), a + replaced.length);
    }
    return { ok: true, count };
  }

  if (el.isContentEditable) {
    const source = el.innerText ?? el.textContent ?? "";
    const replaced = replaceWithCount(source);
    if (count > 0) {
      el.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      document.execCommand("insertText", false, replaced);
    }
    return { ok: true, count };
  }

  return { ok: false, error: "No editable composer found" };
}
