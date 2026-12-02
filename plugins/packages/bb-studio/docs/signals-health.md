# Health sources for Signals

Four poll-source templates that watch services and say so once per outage. They live in
`signals-templates/health/`. Each one runs a check, keeps the open outages in its Signals
cursor, and prints:

| Event | When | id |
|---|---|---|
| `health.down` | a problem shows for the first time | `<key>@<since>` |
| `health.worse` | the problem's first number reached `worseFactor` × the one reported (only with `worseFactor`) | `<key>@<since>.w<n>` |
| `health.recovered` | the problem is gone | `<key>@<since>.ok` |
| `health.checked` | every run that wasn't skipped (unless `logRuns` is false); ruled `drop` | `run@<time>` |

A problem's key is the check's own key (a URL, an automation id) or its text with the numbers
masked, so "spent $5.04" and "spent $5.30" are one problem. While a problem lasts, nothing more is
printed. The cursor is saved only after the events are handled. If Studio stops between handling
the events and saving the cursor, the next run starts from the older cursor: a `worse` or
`recovered` event comes again with the same id (it is built from the outage's start), and dedupe
drops it; a `down` event comes again with a new id (built from the time of the run), so that
outage is reported once more. `health.checked` ("All clear", or "2 open: …") puts each run in the
Signals log, and the templates set `silentAfter` to three intervals plus ten minutes, so a
source that stops running raises Signals' "silent" alert.

A check can skip a run (this machine is offline, the host is busy with a backup): no events,
and the cursor stays as it was, so nothing goes down or recovers. Bad settings or a missing
credentials file or a failing credentials command exit 78; Signals stops the source and raises
its "down" alert.

### Credentials

Where a check takes `credentialsFile` (a KEY=VALUE env file: `export`, quotes and comments
allowed), it also takes `credentialsCommand`: a command whose stdout is that same KEY=VALUE text,
for a machine with no plaintext env files (a secret store such as `secret env <name>`).

- It is an argv list, `["/absolute/path/to/command", "arg", …]`. The first item must be an
  absolute path. It runs without a shell, so `;`, `$()` and quotes in the arguments are passed
  as they are.
- It has 15 s to finish (then it is killed) and may print at most 64 KB. stderr is discarded.
  The timeout kills only the command itself, not processes it starts: a wrapper script should
  `exec` the real command.
- A non-zero exit, a timeout, too much output or a bad list is a config error: the log says only
  `the credentials command <basename> failed: exit <code>` (or `timed out`), never the output,
  and the source exits 78.
- When both are set, `credentialsCommand` wins and `credentialsFile` is not read. An empty
  `credentialsCommand` (`""` or `[]`) counts as unset.
- Values are never logged. The shared code is `lib/credentials.mjs` (a copy of it is in the
  Fastmail templates' `lib/`; a test keeps the two identical).

## Rules

The rules script reads `settings.json`:

| Setting | Values | Default | What it does |
|---|---|---|---|
| `onDown` | `wake` \| `card` | `wake` | `down` and `worse` wake the source's `owner`, or become an alert card |
| `priority` | `urgent` \| `normal` \| `low` | `normal` | `urgent` wakes at once and passes quiet hours |
| `onRecovered` | `digest` \| `wake` \| `drop` | `digest` | what the recovery becomes |
| `link` | `{label, href}` | none | the alert card's link (for example "Open site") |
| `runbook` | text | none | carried in the event's `data.runbook` for the woken agent, and shown on the card |

The recovery always resolves the outage's card (and its `worse` cards) through the rules
result's `resolves` (docs/signals.md); a wake still held by quiet hours or waiting in the wake
batch is not sent. Cards aren't held for quiet hours: an alert card shows at once, and never
pushes to the phone.

The alert card's primary is **Recheck** (`actions/recheck`): it runs the check again, quickly
(one try, shorter timeouts, the parts at once; at most about 23 s, under the 30 s action limit).
Commands stay in the script's process group, so a killed Recheck takes them with it. The card resolves only when the
problem is gone; otherwise it stays open with "Still failing: …".

## The checks

All checks are read-only: GETs, `ssh` running a read-only command, `sqlite3 -readonly`.
Credentials come from the env file each setting names; only the keys asked for are read, and
no value is printed.

### `uptime`

Each URL in `urls` (`{url, status}`) must answer that status, redirects not followed. A URL is
tried `tries` times (3), `gapSeconds` (5) apart, `timeoutSeconds` (15) each, all URLs at once.
When `offlineProbe` doesn't answer either, the run is skipped.

### `service-health`

- `healthTargets` (`{name, url}`): `GET <url>/api/health` with `Authorization: Bearer <token>`
  (the `tokenKey` from `credentialsCommand` or `credentialsFile`). No answer, non-JSON, `ok` false or any `problems`
  (`{kind, message}`) are problems.
- `statusChecks` (`{name, url, status}`): the URL must answer `status` (200).
- `audit` (optional): `{name, ssh, host, dir, jobs: {<job>: <hours>}}`. Reads, over ssh,
  `<dir>/PAUSED` and the last 50 lines of `<dir>/audit/<job>.jsonl` (`{ok, finishedAt}` lines).
  A job with no log, no success, or no success within its hours is a problem; so is a set
  PAUSED file, or ssh failing.

### `heartbeat`

- `usage`: `{label, command, credentialsFile or credentialsCommand, envMap: {<variable>: <key in the file>},
  timeoutSeconds, fiveHourMinPercent}`. Runs a usage CLI that prints `5-hour: N% left` and
  `Weekly: …`. No `Weekly:` line is a problem ("usage check failed"); so is a 5-hour window under
  `fiveHourMinPercent`.
- `failedRuns`: `{db, windowMinutes, limit}`. Each automation whose latest failed run in bb's
  automations database started within the window is a problem, keyed by the automation.

### `ssh-health`

`ssh <host> <command>`; exit 0 is healthy, otherwise each output line (stdout and stderr) is a
problem. Past `timeoutSeconds` (100) it is one "did not answer" problem. `host` must be a plain
destination not starting with `-`, and `--` goes before it (for `audit.host` too; audit job
names are plain names without `/` or `..`). When `busyCheck` is set
and `ssh <host> <busyCheck>` exits 0, the run is skipped. `worseFactor` (1.4) re-raises a
problem whose number grew.

## Install

```
signals-templates/health/install --signals <Signals folder> --template <uptime|service-health|heartbeat|ssh-health> \
  --id <source id> --owner <run_…|thr_…> [--name <name>] [--settings <my-settings.json>] [--disabled]
```

The settings file holds your hosts, URLs and credentials file paths or commands, so they stay out of the
repository; its `source` object goes over `source.json` (`interval`, `quietHours`, `timeout`).
A later install replaces the scripts and `lib/` and keeps `source.json` and `settings.json`
(`--reset-config` rewrites them). Then reload Signals (`signals.reload`).

To see a check's current problems without touching anything: `SIGNALS_DIR=<source folder> ./source --check`
from the source folder.

## Test

`node --test signals-templates/health/test/*.test.mjs` (part of `pnpm test:scripts`), and
`src/signals/health.e2e.test.ts`, which runs `uptime` through the Signals core: one card per
outage, Recheck while down, the card resolved on recovery, a wake cancelled by a quick recovery.
