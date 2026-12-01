// A publisher's custom card. HTML runs in a sandboxed frame: scripts but no
// same origin, and a CSP with no network (no fetch, images only as data:).
// The card gets its `data` by postMessage and may post edits back
// ({ type: "feed-edits", edits }); it can't post actions, which only the
// frame's buttons send.
//
// A mini app card runs the app's current version in the mini frame
// (src/minis/server/frame.ts: opaque origin, connect-src 'none') in card mode
// (`card=1`: none of the app's saved state, no approved image hosts). This
// relay is its only host: the card's data arrives as `playground.state`, and
// `playground.emit("feed-edits", { … })` sends edits. Every call (db, fetch,
// bb.*), save, send and expose is refused or ignored, so the card reaches
// nothing and can't act.
import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import type { rpcContract as minisContract } from "../../minis/contract";
import { frameUrl, MINI_MESSAGE } from "../../minis/shared";
import { useDarkMode } from "../../kit/ui/dark-mode";
import type { feedPayloadSchemas } from "../contract";

type CustomPayload = z.output<(typeof feedPayloadSchemas)["custom"]>;

export const CUSTOM_CARD_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const MAX_HEIGHT = 480;

/** The frame's document: the publisher's HTML behind a no-network CSP, with a tiny bridge. */
export function customCardDocument(html: string): string {
  const bridge = `<script>(function(){var data=null;window.feed={get data(){return data},edit:function(edits){parent.postMessage({type:"feed-edits",edits:edits},"*")}};addEventListener("message",function(e){if(e.source===parent&&e.data&&e.data.type==="feed-data"){data=e.data.data;dispatchEvent(new CustomEvent("feed-data",{detail:data}))}});})();</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CUSTOM_CARD_CSP}"><style>html,body{margin:0;font:13px/1.45 system-ui,sans-serif;color:#ecebe6;background:transparent}</style>${bridge}</head><body>${html}</body></html>`;
}

/** Edits a card posted, or null when the message isn't one (wrong frame, wrong shape). */
export function cardEdits(event: Pick<MessageEvent, "source" | "data">, frame: Window | null, checked = false): Record<string, unknown> | null {
  if (!checked && (!frame || event.source !== frame)) return null;
  const data = event.data as { type?: unknown; edits?: unknown } | null;
  if (!data || data.type !== "feed-edits" || !data.edits || typeof data.edits !== "object" || Array.isArray(data.edits)) return null;
  const edits = Object.fromEntries(Object.entries(data.edits as Record<string, unknown>).slice(0, 50));
  return JSON.stringify(edits).length <= 20_000 ? edits : null;
}

export function CustomCard({ itemId, payload, onEdits }: { itemId: string; payload: CustomPayload; onEdits(edits: Record<string, unknown>): void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const onEditsRef = useRef(onEdits);
  onEditsRef.current = onEdits;
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      const edits = cardEdits(event, frame.current?.contentWindow ?? null);
      if (edits) onEditsRef.current(edits);
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);
  if (payload.card.type === "mini") {
    return <MiniCardFrame miniId={payload.card.miniId} data={payload.data ?? null} height={payload.height} onEdits={(edits) => onEditsRef.current(edits)} />;
  }
  const send = () => frame.current?.contentWindow?.postMessage({ type: "feed-data", data: payload.data ?? null }, "*");
  return (
    <div className="overflow-hidden rounded-md border border-border bg-muted/30">
      <iframe ref={frame} key={itemId} title="Custom card" sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={customCardDocument(payload.card.html)}
        onLoad={send} data-testid="feed-custom-frame" className="block w-full border-0" style={{ height: Math.min(payload.height ?? 180, MAX_HEIGHT) }} />
      <p className="flex items-center gap-1.5 px-3 py-1.5 text-[11px] text-muted-foreground">Sandboxed card</p>
    </div>
  );
}

/** What the feed's mini host does with one frame message: only edits, size and ready count; calls are refused. */
export type CardRelay =
  | { kind: "ready" }
  | { kind: "size"; height: number }
  | { kind: "edits"; edits: Record<string, unknown> }
  | { kind: "refuse"; id: number; error: string }
  | null;

export function miniCardRelay(data: unknown): CardRelay {
  const message = data as { type?: unknown; op?: unknown; id?: unknown; name?: unknown; data?: unknown; height?: unknown } | null;
  if (!message || message.type !== MINI_MESSAGE) return null;
  switch (message.op) {
    case "ready": return { kind: "ready" };
    case "size": return typeof message.height === "number" && Number.isFinite(message.height) ? { kind: "size", height: Math.round(message.height) } : null;
    case "emit": {
      if (message.name !== "feed-edits") return null;
      const edits = cardEdits({ source: null, data: { type: "feed-edits", edits: message.data } } as never, null, true);
      return edits ? { kind: "edits", edits } : null;
    }
    case "call": return typeof message.id === "number" ? { kind: "refuse", id: message.id, error: "A feed card can't reach data, the network or the app." } : null;
    default: return null;
  }
}

function MiniCardFrame({ miniId, data, height, onEdits }: { miniId: string; data: unknown; height?: number | undefined; onEdits(edits: Record<string, unknown>): void }) {
  const rpc = useRpc<typeof minisContract>();
  const dark = useDarkMode();
  const frame = useRef<HTMLIFrameElement>(null);
  const [mini, setMini] = useState<{ versionId: string; name: string } | null | "missing">(null);
  const [fitted, setFitted] = useState<number | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const editsRef = useRef(onEdits);
  editsRef.current = onEdits;
  useEffect(() => {
    let live = true;
    rpc.call("minis.get", { id: miniId }).then(
      ({ mini: found }) => { if (live) setMini(found?.versionId ? { versionId: found.versionId, name: found.name } : "missing"); },
      () => { if (live) setMini("missing"); },
    );
    return () => { live = false; };
  }, [rpc, miniId]);
  useEffect(() => {
    const post = (message: Record<string, unknown>) => frame.current?.contentWindow?.postMessage({ type: MINI_MESSAGE, ...message }, "*");
    const listen = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const relay = miniCardRelay(event.data);
      if (!relay) return;
      if (relay.kind === "ready") post({ op: "state", state: dataRef.current });
      else if (relay.kind === "size") setFitted(relay.height);
      else if (relay.kind === "edits") editsRef.current(relay.edits);
      else post({ op: "reply", id: relay.id, ok: false, error: relay.error });
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);
  if (mini === "missing") return <p className="text-[13px] text-muted-foreground" data-testid="feed-custom-missing">The card's app is gone.</p>;
  if (!mini) return <div className="h-24 rounded-md bg-muted/30" />;
  const shown = Math.min(MAX_HEIGHT, Math.max(80, fitted ?? height ?? 180));
  return (
    <div className="overflow-hidden rounded-md border border-border bg-muted/30">
      <iframe ref={frame} title={mini.name} src={`${frameUrl(miniId, mini.versionId, dark ? "dark" : "light")}&card=1`}
        sandbox="allow-scripts" referrerPolicy="no-referrer" data-testid="feed-custom-mini" className="block w-full border-0 bg-transparent" style={{ height: shown }} />
      <p className="px-3 py-1.5 text-[11px] text-muted-foreground">Sandboxed card</p>
    </div>
  );
}
