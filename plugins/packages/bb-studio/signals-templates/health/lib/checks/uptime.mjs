// Uptime: each URL must answer its status (no redirects followed). A URL is tried `tries` times,
// `gapSeconds` apart, before it counts as a problem. When the probe URL doesn't answer either, this
// machine is offline: the run is skipped, so nothing goes down or recovers. Read-only GETs.
import { ConfigError, httpStatus } from "../health.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function check(settings, { quick = false } = {}) {
  const urls = Array.isArray(settings.urls) ? settings.urls : [];
  if (!urls.length || urls.some((u) => typeof u?.url !== "string" || !/^https?:\/\//.test(u.url))) throw new ConfigError("urls: a list of {url, status}");
  const timeoutMs = (quick ? 8 : settings.timeoutSeconds ?? 15) * 1000;
  const tries = quick ? 1 : Math.max(1, settings.tries ?? 3);
  const gapMs = (settings.gapSeconds ?? 5) * 1000;
  if (settings.offlineProbe && (await httpStatus(settings.offlineProbe, { timeoutMs: quick ? 5000 : 8000 })) === null) return { skip: "offline (the probe URL didn't answer)" };
  const problems = await Promise.all(urls.map(async ({ url, status = 200 }) => {
    let got = null;
    for (let i = 0; i < tries; i++) {
      if (i) await sleep(gapMs);
      got = await httpStatus(url, { timeoutMs });
      if (got === status) return null;
    }
    return { key: `url:${url}`, text: `${url} answered ${got ?? "nothing"}` };
  }));
  return { problems: problems.filter(Boolean) };
}
