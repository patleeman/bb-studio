// `::terminal{id="term_…"}` or `::terminal{tmux="session" title="…"}` inline card in chat replies.
import { useCallback, useEffect, useRef, useState } from "react";
import { useBbNavigate, useSdk, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { CHAT_CARD, CHAT_CARD_HEAD, Icon } from "../kit/app/index";
import { member, workbenchOf } from "../kit/app/host-sdk";
import { cn } from "../kit/ui/index";

const TERMINAL_ID_RE = /^term_[a-zA-Z0-9_-]{4,64}$/;
const TMUX_NAME_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;
// Strip CSI, OSC, and single-char ANSI escape sequences so terminal tail renders cleanly.
const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function decodeBase64Utf8(b64: string): string {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

export function cleanTerminalText(raw: string, maxLines: number): string {
  const plain = raw
    .replace(ANSI_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\n]*\r/g, "");
  const lines = plain.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-maxLines).join("\n");
}

interface TerminalSummary {
  id: string;
  title: string;
  status: string;
  exitCode: number | null;
}

interface TerminalsApi {
  get?: (input: { terminalId: string; signal?: AbortSignal }) => Promise<{ id: string; title?: string | null; status?: string; exitCode?: number | null }>;
  output?: (input: { terminalId: string; tailBytes?: number; signal?: AbortSignal }) => Promise<{
    chunks: Array<{ seq: number; dataBase64: string }>;
    status: string;
    exitCode: number | null;
  }>;
  create?: (input: {
    cols: number;
    rows: number;
    scope: { kind: "thread"; threadId: string };
    title?: string;
    start?: { mode: "argv"; argv: string[] };
  }) => Promise<{ id: string; title?: string | null; status?: string; exitCode?: number | null }>;
}

const POLL_MS = 3_000;

export function TerminalCard({ attributes, message }: PluginMessageDirectiveProps) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const terminals = (sdk as { terminals?: TerminalsApi }).terminals;
  const terminalsRef = useRef(terminals);
  terminalsRef.current = terminals;

  const rawId = (attributes.id ?? "").trim();
  const rawTmux = (attributes.tmux ?? "").trim();
  const labelOverride = (attributes.title ?? "").trim();
  const maxLines = Math.max(4, Math.min(40, Number(attributes.lines) || 12));

  const validId = TERMINAL_ID_RE.test(rawId) ? rawId : "";
  const validTmux = !validId && TMUX_NAME_RE.test(rawTmux) ? rawTmux : "";

  const [terminalId, setTerminalId] = useState(validId);
  const [summary, setSummary] = useState<TerminalSummary | null>(null);
  const [tail, setTail] = useState<string>("");
  const [missing, setMissing] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    setTerminalId(validId);
    setMissing(false);
    setAttachError(null);
  }, [validId, validTmux]);

  useEffect(() => {
    if (!terminalId || !terminalsRef.current?.output) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const load = async () => {
      const api = terminalsRef.current;
      if (!api?.output) return;
      try {
        const [meta, out] = await Promise.all([
          api.get ? api.get({ terminalId }).catch(() => null) : Promise.resolve(null),
          api.output({ terminalId, tailBytes: 8192 }),
        ]);
        if (cancelled) return;
        const text = out.chunks.map((c) => decodeBase64Utf8(c.dataBase64)).join("");
        setTail(cleanTerminalText(text, maxLines));
        setSummary({
          id: terminalId,
          title: (meta?.title ?? "").trim() || labelOverride || validTmux || terminalId,
          status: out.status ?? meta?.status ?? "running",
          exitCode: out.exitCode ?? meta?.exitCode ?? null,
        });
        setMissing(false);
        if ((out.status ?? meta?.status) === "running") {
          timer = setTimeout(load, POLL_MS);
        }
      } catch {
        if (!cancelled) setMissing(true);
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [terminalId, labelOverride, validTmux, maxLines]);

  const openInPanel = useCallback(
    async (id: string) => {
      const threadId = message?.threadId ?? null;
      const wb = threadId ? workbenchOf(navigate, threadId) : null;
      if (wb) {
        const ok = await wb.open({ kind: "terminal", terminalId: id }, { focus: true }).catch(() => null);
        if (ok) return;
      }
      const openTerm = member(navigate, "experimental_openTerminal");
      if (typeof openTerm === "function") {
        await Promise.resolve((openTerm as (o: { terminalId: string }) => Promise<boolean>).call(navigate, { terminalId: id })).catch(() => false);
      }
    },
    [message?.threadId, navigate],
  );

  const attachTmux = useCallback(async () => {
    if (!validTmux || !terminals?.create || attaching) return;
    const threadId = message?.threadId ?? null;
    if (!threadId) {
      setAttachError("Open this thread to attach a terminal.");
      return;
    }
    setAttaching(true);
    setAttachError(null);
    try {
      const created = await terminals.create({
        cols: 120,
        rows: 36,
        scope: { kind: "thread", threadId },
        title: labelOverride || `tmux: ${validTmux}`,
        start: { mode: "argv", argv: ["tmux", "attach", "-r", "-t", validTmux] },
      });
      setTerminalId(created.id);
      await openInPanel(created.id);
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : "Could not attach to tmux session");
    } finally {
      setAttaching(false);
    }
  }, [validTmux, terminals, attaching, message?.threadId, labelOverride, openInPanel]);

  if (!validId && !validTmux) return null;

  const title = summary?.title || labelOverride || (validTmux ? `tmux: ${validTmux}` : terminalId);
  const running = summary?.status === "running";
  const exited = summary != null && !running;
  const exitOk = exited && (summary.exitCode === 0 || summary.exitCode === null);

  return (
    <div
      data-testid="terminal-card"
      data-terminal-id={terminalId || undefined}
      data-tmux={validTmux || undefined}
      className={cn(CHAT_CARD, "my-2 overflow-hidden")}
    >
      <div className={cn(CHAT_CARD_HEAD, "flex items-center gap-2 px-3 py-2")}>
        <Icon name="Terminal" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-[12.5px] font-medium text-foreground">{title}</span>
        {validTmux && !terminalId && (
          <span className="shrink-0 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            tmux
          </span>
        )}
        {running && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-400">
            <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
            Running
          </span>
        )}
        {exited && (
          <span
            className={cn(
              "inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10.5px] font-medium",
              exitOk ? "bg-muted/60 text-muted-foreground" : "bg-destructive/15 text-destructive",
            )}
          >
            Exited{summary.exitCode !== null ? ` (${summary.exitCode})` : ""}
          </span>
        )}
        {missing && !summary && (
          <span className="shrink-0 text-[11px] text-muted-foreground">Ended</span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {terminalId && tail && (
            <button
              type="button"
              onClick={() => setCollapsed((c) => !c)}
              className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            >
              {collapsed ? "Show" : "Hide"}
            </button>
          )}
          {terminalId ? (
            <button
              type="button"
              data-testid="terminal-card-open"
              onClick={() => void openInPanel(terminalId)}
              className="rounded px-2 py-0.5 text-[11.5px] font-medium text-foreground/90 hover:bg-accent/70"
            >
              Open terminal
            </button>
          ) : (
            <button
              type="button"
              data-testid="terminal-card-attach"
              disabled={attaching}
              onClick={() => void attachTmux()}
              className="rounded px-2 py-0.5 text-[11.5px] font-medium text-foreground/90 hover:bg-accent/70 disabled:opacity-50"
            >
              {attaching ? "Attaching…" : "Attach live"}
            </button>
          )}
        </div>
      </div>

      {attachError && (
        <div className="border-t border-border/40 px-3 py-1.5 text-[11.5px] text-destructive">
          {attachError}
        </div>
      )}

      {terminalId && tail && !collapsed && (
        <pre
          data-testid="terminal-card-output"
          className="max-h-56 overflow-auto border-t border-border/40 bg-black/30 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-words"
        >
          {tail}
        </pre>
      )}
    </div>
  );
}
