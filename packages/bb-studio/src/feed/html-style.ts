// The feed's one stylesheet for HTML bodies (src/feed/html.ts), shared by
// the desktop (ui/FeedHtml.tsx puts it in the page) and the phone (gen:contracts
// writes it into ios/Shared/Generated/FeedHTMLStyle.swift; the phone's
// WKWebView loads it). Same HTML, same look, everywhere.
//
// It reads the app's tokens: --foreground, --muted-foreground, --border,
// --success, --warning, --destructive and their text shades, --font-sans,
// --font-mono, --radius. The desktop's theme sets them; the phone sets them
// from its look. Blue and violet aren't theme tokens: they're mixed toward
// the foreground, so they read on a light or a dark page. Everything is
// sized in em from --fh-size, so the phone's Dynamic Type scales it all.
// Scoped under .feed-html, so it touches nothing else.
export const FEED_HTML_CSS = `
.feed-html {
  --fh-fg: var(--foreground, #1c1c1e);
  --fh-muted: var(--muted-foreground, color-mix(in srgb, var(--fh-fg) 62%, transparent));
  --fh-border: var(--border, color-mix(in srgb, var(--fh-fg) 14%, transparent));
  --fh-sunk: color-mix(in srgb, var(--fh-fg) 4.5%, transparent);
  --fh-radius: var(--radius, 8px);
  --fh-blue: #3b82f6;
  --fh-green: var(--success, #22a06b);
  --fh-amber: var(--warning, #e0a100);
  --fh-violet: #8b5cf6;
  --fh-red: var(--destructive, #e5484d);
  --fh-gray: var(--fh-muted);
  --fh-blue-text: color-mix(in oklab, var(--fh-blue) 72%, var(--fh-fg));
  --fh-green-text: var(--success-foreground, color-mix(in oklab, var(--fh-green) 72%, var(--fh-fg)));
  --fh-amber-text: var(--warning-text, color-mix(in oklab, var(--fh-amber) 66%, var(--fh-fg)));
  --fh-violet-text: color-mix(in oklab, var(--fh-violet) 72%, var(--fh-fg));
  --fh-red-text: var(--destructive-text, color-mix(in oklab, var(--fh-red) 72%, var(--fh-fg)));
  --fh-gray-text: var(--fh-muted);
  container-type: inline-size;
  color: var(--fh-fg);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  font-size: var(--fh-size, 13.5px);
  line-height: 1.55;
  overflow-wrap: break-word;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
}
.feed-html * { box-sizing: border-box; }
.feed-html :where(p, ul, ol, pre, blockquote, table, figure, hr, .callout, .stats, .kv, .cols) { margin: 0 0 0.8em; }
.feed-html :where(div, li, td, th, blockquote, figure, .callout, .stat, .cols > *) > :last-child { margin-bottom: 0; }
.feed-html > :first-child { margin-top: 0; }
.feed-html > :last-child { margin-bottom: 0; }

.feed-html h2 { font-size: 1.2em; font-weight: 650; line-height: 1.3; letter-spacing: -0.005em; margin: 1.15em 0 0.45em; }
.feed-html h3 { font-size: 1.06em; font-weight: 600; line-height: 1.35; margin: 1.05em 0 0.4em; }
.feed-html h4 {
  font-size: 0.78em; font-weight: 650; line-height: 1.4; letter-spacing: 0.06em; text-transform: uppercase;
  color: var(--fh-muted); margin: 1.2em 0 0.45em;
}
.feed-html p { margin-top: 0; }
.feed-html strong, .feed-html b { font-weight: 600; }
.feed-html em, .feed-html i { font-style: italic; }
.feed-html a {
  color: inherit; font-weight: 500; text-decoration: underline; text-underline-offset: 0.18em;
  text-decoration-color: color-mix(in srgb, var(--fh-fg) 38%, transparent); cursor: pointer;
}
.feed-html a:hover { text-decoration-color: currentColor; }
.feed-html code {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 0.88em;
  background: var(--fh-sunk); border: 1px solid var(--fh-border); border-radius: 4px; padding: 0.05em 0.3em;
}
.feed-html pre {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 0.86em; line-height: 1.5;
  background: var(--fh-sunk); border: 1px solid var(--fh-border); border-radius: var(--fh-radius);
  padding: 0.7em 0.85em; overflow-x: auto; white-space: pre;
}
.feed-html pre code { background: none; border: 0; padding: 0; font-size: inherit; }
.feed-html ul, .feed-html ol { padding-left: 1.4em; }
.feed-html ul { list-style: disc; }
.feed-html ol { list-style: decimal; }
.feed-html ul ul { list-style: circle; }
.feed-html li { margin: 0; }
.feed-html li + li { margin-top: 0.25em; }
.feed-html li > ul, .feed-html li > ol { margin: 0.25em 0 0; }
.feed-html li::marker { color: var(--fh-muted); }
.feed-html blockquote { border-left: 3px solid var(--fh-border); padding: 0.1em 0 0.1em 0.9em; color: color-mix(in srgb, var(--fh-fg) 82%, transparent); }
.feed-html hr { border: 0; border-top: 1px solid var(--fh-border); margin: 1.2em 0; height: 0; }

.feed-html table {
  display: block; width: max-content; max-width: 100%; overflow-x: auto;
  border-collapse: collapse; font-size: 0.93em; font-variant-numeric: tabular-nums;
}
.feed-html th, .feed-html td { padding: 0.45em 1em 0.45em 0; border-bottom: 1px solid var(--fh-border); text-align: left; vertical-align: top; }
.feed-html th:last-child, .feed-html td:last-child { padding-right: 0; }
.feed-html th { font-size: 0.86em; font-weight: 600; color: var(--fh-muted); white-space: nowrap; }
.feed-html tbody tr:last-child > * { border-bottom: 0; }

.feed-html figure { margin-left: 0; margin-right: 0; }
.feed-html img { display: block; max-width: 100%; height: auto; border-radius: calc(var(--fh-radius) - 2px); }
.feed-html figcaption { font-size: 0.85em; color: var(--fh-muted); margin-top: 0.45em; }

.feed-html .muted { color: var(--fh-muted); }

/* An image that isn't loaded (images are off until the user asks): where it comes from. */
.feed-html .img-off {
  display: inline-flex; align-items: center; gap: 0.5em; max-width: 100%; vertical-align: middle;
  font-size: 0.82em; line-height: 1.4; color: var(--fh-muted);
  border: 1px dashed var(--fh-border); border-radius: calc(var(--fh-radius) - 2px); background: var(--fh-sunk);
  padding: 0.4em 0.75em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.feed-html .img-off::before {
  content: ""; flex: none; width: 1.1em; height: 0.85em; border: 1.5px solid currentColor; border-radius: 2px;
  background: linear-gradient(135deg, transparent 52%, currentColor 52%, currentColor 64%, transparent 64%);
  opacity: 0.8;
}
.feed-html figure > .img-off { display: flex; }

.feed-html span.blue { --fh-accent: var(--fh-blue); --fh-accent-text: var(--fh-blue-text); }
.feed-html span.green { --fh-accent: var(--fh-green); --fh-accent-text: var(--fh-green-text); }
.feed-html span.amber { --fh-accent: var(--fh-amber); --fh-accent-text: var(--fh-amber-text); }
.feed-html span.violet { --fh-accent: var(--fh-violet); --fh-accent-text: var(--fh-violet-text); }
.feed-html span.red { --fh-accent: var(--fh-red); --fh-accent-text: var(--fh-red-text); }
.feed-html span.gray { --fh-accent: var(--fh-gray); --fh-accent-text: var(--fh-gray-text); }
.feed-html span:is(.blue, .green, .amber, .violet, .red, .gray) { color: var(--fh-accent-text); }
.feed-html .badge {
  --fh-accent: var(--fh-gray); --fh-accent-text: var(--fh-gray-text);
  display: inline-block; vertical-align: 0.08em; white-space: nowrap;
  font-size: 0.76em; font-weight: 600; line-height: 1.55; letter-spacing: 0.01em;
  padding: 0 0.6em; border-radius: 999px;
  color: var(--fh-accent-text); background: color-mix(in srgb, var(--fh-accent) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--fh-accent) 22%, transparent);
}

.feed-html .callout {
  --fh-tone: var(--fh-blue); --fh-tone-text: var(--fh-blue-text);
  border: 1px solid color-mix(in srgb, var(--fh-tone) 28%, transparent); border-left: 3px solid var(--fh-tone);
  background: color-mix(in srgb, var(--fh-tone) 8%, transparent); border-radius: var(--fh-radius);
  padding: 0.65em 0.9em;
}
.feed-html .callout.warn { --fh-tone: var(--fh-amber); --fh-tone-text: var(--fh-amber-text); }
.feed-html .callout.success { --fh-tone: var(--fh-green); --fh-tone-text: var(--fh-green-text); }
.feed-html .callout.danger { --fh-tone: var(--fh-red); --fh-tone-text: var(--fh-red-text); }
.feed-html .callout > :first-child > strong:first-child,
.feed-html .callout > strong:first-child { color: var(--fh-tone-text); }

.feed-html .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5em, 1fr)); gap: 0.55em; }
.feed-html .stat {
  border: 1px solid var(--fh-border); border-radius: var(--fh-radius); background: var(--fh-sunk);
  padding: 0.6em 0.8em; min-width: 0;
}
.feed-html .stat .label { display: block; font-size: 0.78em; font-weight: 500; color: var(--fh-muted); line-height: 1.35; }
.feed-html .stat .value {
  display: block; font-size: 1.5em; font-weight: 650; line-height: 1.2; margin-top: 0.12em;
  font-variant-numeric: tabular-nums; letter-spacing: -0.01em;
}
.feed-html .stat .value:is(.blue, .green, .amber, .violet, .red, .gray) { color: var(--fh-accent-text); }

.feed-html .kv { display: grid; grid-template-columns: minmax(5.5em, max-content) minmax(0, 1fr); gap: 0.35em 1.1em; }
.feed-html .kv > * { margin: 0; min-width: 0; }
.feed-html .kv > :nth-child(odd) { color: var(--fh-muted); }

.feed-html .cols { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.8em 1.4em; }
@container (min-width: 520px) {
  .feed-html .cols { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`.trim() + "\n";
