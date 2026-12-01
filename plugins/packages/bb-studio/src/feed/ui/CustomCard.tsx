// A publisher's custom card. HTML runs in a sandboxed frame: scripts but no
// same origin, and a CSP with no network (no fetch, images only as data:).
// The card gets its `data` by postMessage and may post edits back
// ({ type: "feed-edits", edits }); it can't post actions, which only the
// frame's buttons send. A mini app card shows its summary and opens the app.
import { useEffect, useRef } from "react";
import type { z } from "zod";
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
export function cardEdits(event: Pick<MessageEvent, "source" | "data">, frame: Window | null): Record<string, unknown> | null {
  if (!frame || event.source !== frame) return null;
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
    return <p className="text-[13px] text-muted-foreground" data-testid="feed-custom-mini">App card · {payload.card.miniId}</p>;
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
