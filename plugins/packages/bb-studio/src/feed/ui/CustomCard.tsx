// A publisher's custom card, in one of two forms.
//
// HTML: static. A plugin can't stop a frame that runs scripts from
// navigating itself (CSP has no working control for it), and a navigation can
// carry data out in its URL. So the card runs no scripts: the frame's sandbox
// has no allow-scripts, the HTML is cleaned (no script, meta refresh, base,
// form, embedded frames, or link targets), and the CSP blocks every load but
// inline styles and data: images. It can't edit or act.
//
// Mini app: interactive. It runs the app's current version in the mini frame
// (src/minis/server/frame.ts: opaque origin, connect-src 'none') in card mode
// (`card=1`: none of the app's saved state, no approved image hosts). This
// relay is its only host. Messages count only from that frame's window with
// the opaque origin "null"; the item's data is sent once, at the first ready;
// `playground.emit("feed-edits", { … })` sends edits, which the server checks
// against the fields the payload declares editable. Every call (db, fetch,
// bb.*) is refused; save, send and expose are ignored. A frame that loads a
// second document (it navigated) is closed.
import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import type { rpcContract as minisContract } from "../../minis/contract";
import { frameUrl, MINI_MESSAGE } from "../../minis/shared";
import { useDarkMode } from "../../kit/ui/dark-mode";
import type { feedPayloadSchemas } from "../contract";

type CustomPayload = z.output<(typeof feedPayloadSchemas)["custom"]>;

export const CUSTOM_CARD_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'";
const MAX_HEIGHT = 480;
const DROP = "script, noscript, meta, base, link, form, iframe, frame, frameset, object, embed, portal, template, svg script";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** The publisher's HTML with nothing that runs, loads or navigates: no scripts, refresh, base, forms, embeds, handlers or link targets. */
export function sanitizeCardHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  for (const node of doc.querySelectorAll(DROP)) node.remove();
  for (const element of doc.body.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || name === "href" || name === "xlink:href" || name === "target" || name === "action" || name === "formaction" || name === "srcdoc" || name === "ping") element.removeAttribute(attribute.name);
      else if ((name === "src" || name === "srcset" || name === "poster" || name === "background") && !/^\s*data:image\//i.test(attribute.value)) element.removeAttribute(attribute.name);
      else if (name === "style" && /url\s*\(/i.test(attribute.value)) element.removeAttribute(attribute.name);
    }
  }
  return doc.body.innerHTML;
}

/** The frame's document: the cleaned HTML behind a CSP that loads nothing. */
export function customCardDocument(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CUSTOM_CARD_CSP}"><style>html,body{margin:0;font:13px/1.45 system-ui,sans-serif;color:#ecebe6;background:transparent}</style></head><body>${sanitizeCardHtml(html)}</body></html>`;
}

/** Edits a card posted, or null: not a plain object, too big, unserializable (circular, BigInt), or prototype keys. */
export function cardEdits(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const edits = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !FORBIDDEN_KEYS.has(key)).slice(0, 50));
  try {
    return JSON.stringify(edits).length <= 20_000 ? edits : null;
  } catch {
    return null;
  }
}

/** Whether a message comes from this card frame: its window, with the opaque origin a sandboxed document has. */
export const fromCardFrame = (event: Pick<MessageEvent, "source" | "origin">, frame: Window | null | undefined) => !!frame && event.source === frame && event.origin === "null";

export function CustomCard({ itemId, payload, onEdits }: { itemId: string; payload: CustomPayload; onEdits(edits: Record<string, unknown>): void }) {
  const onEditsRef = useRef(onEdits);
  onEditsRef.current = onEdits;
  if (payload.card.type === "mini") {
    return <MiniCardFrame key={itemId} miniId={payload.card.miniId} data={payload.data ?? null} height={payload.height} onEdits={(edits) => onEditsRef.current(edits)} />;
  }
  return (
    <div className="overflow-hidden rounded-md border border-border bg-muted/30">
      <iframe key={itemId} title="Custom card" sandbox="" referrerPolicy="no-referrer" srcDoc={customCardDocument(payload.card.html)}
        data-testid="feed-custom-frame" className="block w-full border-0" style={{ height: Math.min(payload.height ?? 180, MAX_HEIGHT) }} />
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
      const edits = cardEdits(message.data);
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
  const sent = useRef(false);
  const loads = useRef(0);
  const [left, setLeft] = useState(false);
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
      if (!fromCardFrame(event, frame.current?.contentWindow)) return;
      const relay = miniCardRelay(event.data);
      if (!relay) return;
      if (relay.kind === "ready") { if (!sent.current) { sent.current = true; post({ op: "state", state: dataRef.current }); } }
      else if (relay.kind === "size") setFitted(relay.height);
      else if (relay.kind === "edits") editsRef.current(relay.edits);
      else post({ op: "reply", id: relay.id, ok: false, error: relay.error });
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);
  if (left) return <p className="text-[13px] text-muted-foreground" data-testid="feed-custom-left">This card tried to leave its frame and was closed.</p>;
  if (mini === "missing") return <p className="text-[13px] text-muted-foreground" data-testid="feed-custom-missing">The card's app is gone.</p>;
  if (!mini) return <div className="h-24 rounded-md bg-muted/30" />;
  const shown = Math.min(MAX_HEIGHT, Math.max(80, fitted ?? height ?? 180));
  return (
    <div className="overflow-hidden rounded-md border border-border bg-muted/30">
      <iframe ref={frame} title={mini.name} src={`${frameUrl(miniId, mini.versionId, dark ? "dark" : "light")}&card=1`}
        onLoad={() => { loads.current += 1; if (loads.current > 1) setLeft(true); }}
        sandbox="allow-scripts" referrerPolicy="no-referrer" data-testid="feed-custom-mini" className="block w-full border-0 bg-transparent" style={{ height: shown }} />
      <p className="px-3 py-1.5 text-[11px] text-muted-foreground">Sandboxed card</p>
    </div>
  );
}
