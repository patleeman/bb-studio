// Lightweight Vim Normal + Visual (v / V) editing engine for BB Studio's composer
// (works on both <textarea> and contenteditable / ProseMirror / TipTap editors).
//
// Uses Selection/Range + execCommand('insertText'/'delete'/'undo') for contenteditable
// so React / TipTap / ProseMirror state stays 100% synchronized.

export type EditorVimSubmode = "normal" | "visual" | "visual-line";

export interface EditorVimResult {
  handled: boolean;
  nextMode?: "normal" | "insert" | "visual" | "visual-line";
  /** True when the user pressed `k` on line 1 (signal to step up into the transcript). */
  exitedTop?: boolean;
  /** True when the user pressed `e` in Visual mode to open an emoji picker / prompt. */
  triggerEmoji?: boolean;
}

let yankRegister = "";
let pendingOp: "d" | "c" | "y" | "g" | null = null;
let pendingOpAt = 0;

export function resetEditorVimPending(): void {
  pendingOp = null;
  pendingOpAt = 0;
}

export function getYankRegister(): string {
  return yankRegister;
}

function isTextarea(el: HTMLElement): el is HTMLTextAreaElement | HTMLInputElement {
  return el.tagName === "TEXTAREA" || el.tagName === "INPUT";
}

function dispatchInput(el: HTMLElement): void {
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function setNativeValue(el: HTMLTextAreaElement | HTMLInputElement, value: string, start: number, end = start): void {
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.setSelectionRange(start, end);
  dispatchInput(el);
}

// ---------------------------------------------------------------------------
// Textarea / Input Vim helpers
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

function moveVerticalTextarea(text: string, pos: number, delta: -1 | 1): { pos: number; hitTop: boolean } {
  const cur = lineBounds(text, pos);
  const col = pos - cur.start;
  if (delta === -1) {
    if (cur.start === 0) return { pos, hitTop: true };
    const prev = lineBounds(text, cur.start - 1);
    return { pos: Math.min(prev.start + col, prev.end), hitTop: false };
  }
  if (cur.end >= text.length) return { pos, hitTop: false };
  const next = lineBounds(text, cur.end + 1);
  return { pos: Math.min(next.start + col, next.end), hitTop: false };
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

function handleTextareaVim(
  el: HTMLTextAreaElement | HTMLInputElement,
  event: KeyboardEvent,
  submode: EditorVimSubmode,
): EditorVimResult {
  const key = event.key;
  const text = el.value;
  const selStart = el.selectionStart ?? 0;
  const selEnd = el.selectionEnd ?? selStart;
  const pos = el.selectionDirection === "backward" ? selStart : selEnd;
  const anchor = el.selectionDirection === "backward" ? selEnd : selStart;
  const now = Date.now();
  if (pendingOp && now - pendingOpAt > 750) pendingOp = null;

  // --- Pending two-key sequences (dd, dw, cc, cw, yy, gg) ---
  if (pendingOp) {
    const op = pendingOp;
    pendingOp = null;
    if (op === "g" && key === "g") {
      el.setSelectionRange(0, 0);
      return { handled: true };
    }
    if ((op === "d" && key === "d") || (op === "c" && key === "c") || (op === "y" && key === "y")) {
      const { start, end } = lineBounds(text, selStart);
      const cutEnd = end < text.length ? end + 1 : end;
      const cutStart = end === text.length && start > 0 ? start - 1 : start;
      yankRegister = text.slice(start, end);
      void navigator.clipboard?.writeText(yankRegister).catch(() => {});
      if (op === "y") return { handled: true };
      if (op === "c") {
        setNativeValue(el, text.slice(0, start) + text.slice(end), start);
        return { handled: true, nextMode: "insert" };
      }
      setNativeValue(el, text.slice(0, cutStart) + text.slice(cutEnd), cutStart);
      return { handled: true };
    }
    if ((op === "d" || op === "c" || op === "y") && key === "w") {
      const end = nextWordStart(text, selStart);
      yankRegister = text.slice(selStart, end);
      void navigator.clipboard?.writeText(yankRegister).catch(() => {});
      if (op === "y") return { handled: true };
      setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
      return { handled: true, nextMode: op === "c" ? "insert" : "normal" };
    }
    return { handled: true };
  }

  // --- Visual / Visual-Line mode ---
  if (submode === "visual" || submode === "visual-line") {
    const a = Math.min(selStart, selEnd);
    const b = Math.max(selStart, selEnd);
    const selected = text.slice(a, b);

    if (key === "y") {
      yankRegister = selected;
      void navigator.clipboard?.writeText(selected).catch(() => {});
      el.setSelectionRange(a, a);
      return { handled: true, nextMode: "normal" };
    }
    if (key === "d" || key === "x") {
      yankRegister = selected;
      void navigator.clipboard?.writeText(selected).catch(() => {});
      setNativeValue(el, text.slice(0, a) + text.slice(b), a);
      return { handled: true, nextMode: "normal" };
    }
    if (key === "c") {
      yankRegister = selected;
      setNativeValue(el, text.slice(0, a) + text.slice(b), a);
      return { handled: true, nextMode: "insert" };
    }
    if (key === "q" || key === ">") {
      const quoted = quoteText(selected);
      setNativeValue(el, text.slice(0, a) + quoted + text.slice(b), a + quoted.length);
      return { handled: true, nextMode: "normal" };
    }
    if (key === "`") {
      const wrapped = wrapCode(selected);
      setNativeValue(el, text.slice(0, a) + wrapped + text.slice(b), a + wrapped.length);
      return { handled: true, nextMode: "normal" };
    }
    if (key === "*") {
      const wrapped = `**${selected}**`;
      setNativeValue(el, text.slice(0, a) + wrapped + text.slice(b), a + wrapped.length);
      return { handled: true, nextMode: "normal" };
    }
    if (key === "e") {
      return { handled: true, triggerEmoji: true };
    }

    // Visual motions extend from anchor -> nextPos
    let nextPos: number | null = null;
    if (key === "h" || key === "ArrowLeft") nextPos = Math.max(0, pos - 1);
    else if (key === "l" || key === "ArrowRight") nextPos = Math.min(text.length, pos + 1);
    else if (key === "w") nextPos = nextWordStart(text, pos);
    else if (key === "b") nextPos = prevWordStart(text, pos);
    else if (key === "0" || key === "^") nextPos = lineBounds(text, pos).start;
    else if (key === "$") nextPos = lineBounds(text, pos).end;
    else if (key === "j" || key === "ArrowDown") nextPos = moveVerticalTextarea(text, pos, 1).pos;
    else if (key === "k" || key === "ArrowUp") nextPos = moveVerticalTextarea(text, pos, -1).pos;
    else if (key === "G") nextPos = text.length;

    if (nextPos !== null) {
      if (submode === "visual-line") {
        const lo = lineBounds(text, Math.min(anchor, nextPos)).start;
        const hi = lineBounds(text, Math.max(anchor, nextPos)).end;
        el.setSelectionRange(lo, hi, nextPos < anchor ? "backward" : "forward");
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
  if (key === "i") return { handled: true, nextMode: "insert" };
  if (key === "a") {
    const next = Math.min(text.length, selStart + 1);
    el.setSelectionRange(next, next);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "I") {
    const { start } = lineBounds(text, selStart);
    el.setSelectionRange(start, start);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "A") {
    const { end } = lineBounds(text, selStart);
    el.setSelectionRange(end, end);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "o") {
    const { end } = lineBounds(text, selStart);
    setNativeValue(el, `${text.slice(0, end)}\n${text.slice(end)}`, end + 1);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "O") {
    const { start } = lineBounds(text, selStart);
    setNativeValue(el, `${text.slice(0, start)}\n${text.slice(start)}`, start);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "v") {
    const end = Math.min(text.length, selStart + 1);
    el.setSelectionRange(selStart, end, "forward");
    return { handled: true, nextMode: "visual" };
  }
  if (key === "V") {
    const { start, end } = lineBounds(text, selStart);
    el.setSelectionRange(start, end, "forward");
    return { handled: true, nextMode: "visual-line" };
  }

  // Single-key operators
  if (key === "x") {
    if (selStart < text.length) {
      yankRegister = text[selStart] ?? "";
      setNativeValue(el, text.slice(0, selStart) + text.slice(selStart + 1), selStart);
    }
    return { handled: true };
  }
  if (key === "D") {
    const { end } = lineBounds(text, selStart);
    yankRegister = text.slice(selStart, end);
    setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
    return { handled: true };
  }
  if (key === "C") {
    const { end } = lineBounds(text, selStart);
    yankRegister = text.slice(selStart, end);
    setNativeValue(el, text.slice(0, selStart) + text.slice(end), selStart);
    return { handled: true, nextMode: "insert" };
  }
  if (key === "p") {
    if (yankRegister) {
      const at = Math.min(text.length, selStart + 1);
      setNativeValue(el, text.slice(0, at) + yankRegister + text.slice(at), at + yankRegister.length);
    }
    return { handled: true };
  }
  if (key === "d" || key === "c" || key === "y" || key === "g") {
    pendingOp = key;
    pendingOpAt = now;
    return { handled: true };
  }

  // Motions
  if (key === "h" || key === "ArrowLeft") {
    const next = Math.max(0, selStart - 1);
    el.setSelectionRange(next, next);
    return { handled: true };
  }
  if (key === "l" || key === "ArrowRight") {
    const next = Math.min(text.length, selStart + 1);
    el.setSelectionRange(next, next);
    return { handled: true };
  }
  if (key === "w") {
    const next = nextWordStart(text, selStart);
    el.setSelectionRange(next, next);
    return { handled: true };
  }
  if (key === "b") {
    const next = prevWordStart(text, selStart);
    el.setSelectionRange(next, next);
    return { handled: true };
  }
  if (key === "e") {
    const next = wordEnd(text, selStart);
    el.setSelectionRange(next, next);
    return { handled: true };
  }
  if (key === "0" || key === "^") {
    const { start } = lineBounds(text, selStart);
    el.setSelectionRange(start, start);
    return { handled: true };
  }
  if (key === "$") {
    const { end } = lineBounds(text, selStart);
    el.setSelectionRange(end, end);
    return { handled: true };
  }
  if (key === "G") {
    el.setSelectionRange(text.length, text.length);
    return { handled: true };
  }
  if (key === "j" || key === "ArrowDown") {
    const moved = moveVerticalTextarea(text, selStart, 1);
    el.setSelectionRange(moved.pos, moved.pos);
    return { handled: true };
  }
  if (key === "k" || key === "ArrowUp") {
    const moved = moveVerticalTextarea(text, selStart, -1);
    if (moved.hitTop) return { handled: true, exitedTop: true };
    el.setSelectionRange(moved.pos, moved.pos);
    return { handled: true };
  }

  return { handled: false };
}

// ---------------------------------------------------------------------------
// ContentEditable (ProseMirror / TipTap) Vim helpers using Selection.modify
// ---------------------------------------------------------------------------

type SelWithModify = Selection & {
  modify?: (alter: "move" | "extend", direction: "forward" | "backward", granularity: "character" | "word" | "line" | "lineboundary" | "documentboundary") => void;
};

function handleContentEditableVim(
  el: HTMLElement,
  event: KeyboardEvent,
  submode: EditorVimSubmode,
): EditorVimResult {
  const sel = window.getSelection() as SelWithModify | null;
  if (!sel || typeof sel.modify !== "function") return { handled: false };
  const key = event.key;
  const alter: "move" | "extend" = submode === "normal" ? "move" : "extend";

  if (submode === "visual" || submode === "visual-line") {
    const selected = sel.toString();
    if (key === "y") {
      yankRegister = selected;
      void navigator.clipboard?.writeText(selected).catch(() => {});
      sel.collapseToStart();
      return { handled: true, nextMode: "normal" };
    }
    if (key === "d" || key === "x") {
      yankRegister = selected;
      void navigator.clipboard?.writeText(selected).catch(() => {});
      document.execCommand("delete");
      return { handled: true, nextMode: "normal" };
    }
    if (key === "c") {
      yankRegister = selected;
      document.execCommand("delete");
      return { handled: true, nextMode: "insert" };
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
    // Normal mode entries & operators
    if (key === "i") return { handled: true, nextMode: "insert" };
    if (key === "a") { sel.modify("move", "forward", "character"); return { handled: true, nextMode: "insert" }; }
    if (key === "I") { sel.modify("move", "backward", "lineboundary"); return { handled: true, nextMode: "insert" }; }
    if (key === "A") { sel.modify("move", "forward", "lineboundary"); return { handled: true, nextMode: "insert" }; }
    if (key === "v") { sel.modify("extend", "forward", "character"); return { handled: true, nextMode: "visual" }; }
    if (key === "V") {
      sel.modify("move", "backward", "lineboundary");
      sel.modify("extend", "forward", "lineboundary");
      return { handled: true, nextMode: "visual-line" };
    }
    if (key === "x") {
      sel.modify("extend", "forward", "character");
      yankRegister = sel.toString();
      document.execCommand("delete");
      return { handled: true };
    }
    if (key === "D" || key === "C") {
      sel.modify("extend", "forward", "lineboundary");
      yankRegister = sel.toString();
      document.execCommand("delete");
      return { handled: true, nextMode: key === "C" ? "insert" : "normal" };
    }
    if (key === "u") {
      document.execCommand("undo");
      return { handled: true };
    }
    if (key === "p" && yankRegister) {
      document.execCommand("insertText", false, yankRegister);
      return { handled: true };
    }
  }

  // Motions (work for both normal & visual)
  if (key === "h" || key === "ArrowLeft") { sel.modify(alter, "backward", "character"); return { handled: true }; }
  if (key === "l" || key === "ArrowRight") { sel.modify(alter, "forward", "character"); return { handled: true }; }
  if (key === "w" || key === "e") { sel.modify(alter, "forward", "word"); return { handled: true }; }
  if (key === "b") { sel.modify(alter, "backward", "word"); return { handled: true }; }
  if (key === "0" || key === "^") { sel.modify(alter, "backward", "lineboundary"); return { handled: true }; }
  if (key === "$") { sel.modify(alter, "forward", "lineboundary"); return { handled: true }; }
  if (key === "G") { sel.modify(alter, "forward", "documentboundary"); return { handled: true }; }
  if (key === "j" || key === "ArrowDown") { sel.modify(alter, "forward", "line"); return { handled: true }; }
  if (key === "k" || key === "ArrowUp") {
    const beforeRange = sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
    sel.modify(alter, "backward", "line");
    if (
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

/** Handles a keydown event while Vim Normal or Visual mode is active inside the composer element. */
export function handleEditorVimKey(
  el: HTMLElement,
  event: KeyboardEvent,
  submode: EditorVimSubmode,
): EditorVimResult {
  if (isTextarea(el)) return handleTextareaVim(el, event, submode);
  if (el.isContentEditable) return handleContentEditableVim(el, event, submode);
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
