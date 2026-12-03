// A made-up status update with an HTML body: tests, the phone's demo and
// screenshots. It uses every Studio class: badges, stats, a callout, a
// table, kv and cols, and one image (off until the user loads it). Every
// name, number and link is invented.
import type { FeedPublishSpec } from "../contract";

export const STATUS_UPDATE_HTML = `
<h2>Where it stands</h2>
<p>The release candidate built and staged overnight. <span class="badge green">On track</span> <span class="badge amber">1 risk</span></p>
<div class="stats">
  <div class="stat"><span class="label">Tests passing</span><span class="value green">1,284</span></div>
  <div class="stat"><span class="label">Failing</span><span class="value red">2</span></div>
  <div class="stat"><span class="label">Open PRs</span><span class="value">7</span></div>
  <div class="stat"><span class="label">p95 latency</span><span class="value">212 ms</span></div>
</div>
<figure><img src="https://example.com/atlas/latency.png" alt="p95 latency over the week"><figcaption>p95 latency, last 7 days.</figcaption></figure>
<div class="callout warn"><p><strong>Risk:</strong> the payments migration needs a 10-minute write freeze. It is planned for Thursday at 06:00 UTC.</p></div>
<h3>What changed</h3>
<ul>
  <li>Search results stream in as they arrive.</li>
  <li>Exports keep the column order you set. <span class="badge blue">UI</span></li>
  <li>Sync retries back off for up to <code>5m</code>.</li>
</ul>
<h3>Checks</h3>
<table>
  <thead><tr><th>Suite</th><th>Status</th><th>Time</th></tr></thead>
  <tbody>
    <tr><td>Unit</td><td><span class="badge green">Passed</span></td><td>4m 12s</td></tr>
    <tr><td>Integration</td><td><span class="badge red">2 failed</span></td><td>11m 40s</td></tr>
    <tr><td>End to end</td><td><span class="badge gray">Queued</span></td><td>—</td></tr>
  </tbody>
</table>
<div class="cols">
  <div><h4>Owners</h4><div class="kv"><span>Release</span><span>Release team</span><span>Payments</span><span>Platform team</span></div></div>
  <div><h4>Links</h4><ul><li><a href="https://example.com/atlas/releases/2.4">Release notes</a></li><li><a href="https://example.com/atlas/ci/1842">CI run 1842</a></li></ul></div>
</div>
<p><span class="muted">Next update after the freeze.</span></p>
`.trim();

export const STATUS_UPDATE: Omit<FeedPublishSpec, "key"> = {
  kind: "text",
  title: "Atlas 2.4 release: on track",
  summary: "1,284 tests passing, 2 failing; one risk: a 10-minute payments write freeze on Thursday.",
  reason: "Release status",
  payload: {
    markdown: "**Atlas 2.4 is on track.** 1,284 tests passing, 2 failing. Risk: the payments migration needs a 10-minute write freeze on Thursday at 06:00 UTC.",
    html: STATUS_UPDATE_HTML,
  },
};
