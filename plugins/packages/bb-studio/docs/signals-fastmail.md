# Signals: the Fastmail sources

Two Signals sources for a Fastmail account, shipped as templates in
`signals-templates/fastmail/`. They follow the contract in
[signals.md](signals.md). They use only Node's standard library (Node 22 or later).

| Source | Mode | How | Events |
|---|---|---|---|
| `fastmail-mail` | push | JMAP EventSource, then `Email/changes` and `Email/get` from the saved Email state | `mail.new` |
| `fastmail-calendar` | poll, every 60 s | CalDAV `sync-collection` per calendar, then `calendar-multiget`; a 10-minute range query for "starts soon" | `cal.new`, `cal.changed`, `cal.cancelled`, `cal.invite`, `cal.soon` |

## Why calendars use CalDAV

Fastmail's public JMAP API has no calendars. Its session lists `core` and
`mail` (an API token can also get submission, vacation response, contacts and
masked email), but not `urn:ietf:params:jmap:calendars`. Fastmail's developer
page says calendars are "via CalDAV" for now. So:

- **Mail** stays on JMAP push. The API token can be **read-only, with the Email
  scope only**, because the source reads and never writes.
- **Calendar** is a CalDAV **poll** source. It uses the Fastmail username and an
  app password with CalDAV access. A calendar whose sync token hasn't moved
  costs one PROPFIND per run and nothing more.
- **Answering invites** is a CalDAV `PUT` of the event, with the user's
  `PARTSTAT` changed (`If-Match` on the ETag, with one retry on 412).
  Fastmail's server schedules implicitly (RFC 6638): when an attendee's
  PARTSTAT changes, the server sends the iTIP REPLY to the organizer. Nothing
  is sent by mail from here. An iTIP reply by mail would need a JMAP token with
  submission, which the read-only token doesn't have. To accept or decline, the
  app password needs **write** access to calendars. A read-only one can poll,
  but every `PUT` fails.

## Install

The Signals data folder is `<Studio data dir>/signals`. On BB Studio that is
`~/.bb-studio/plugins/studio/signals` (see signals.md).

1. **Credentials.** Each file is `chmod 600`, sits outside the source folder, and is never printed:
   - `~/.config/staff/fastmail-api.env`: `FASTMAIL_API_TOKEN=…`. In Fastmail → Settings → Privacy & Security → API tokens, create a **read-only** token with the **Email** scope.
   - `~/.config/staff/fastmail-caldav.env`: `FASTMAIL_USERNAME=…` (the full login address) and `FASTMAIL_CALDAV_APP_PASSWORD=…`. In the same settings page → App passwords, create one with calendar (CalDAV) access. It needs write access if invite cards should answer.

   Other paths or key names go in each source's `settings.json` (`credentialsFile`, `tokenKey`, `usernameKey`, `passwordKey`).

   With no plaintext files (a secret store), set `credentialsCommand` instead: an argv list such as `["/home/me/.local/bin/secret", "env", "fastmail-api"]` whose stdout is the same `KEY=VALUE` lines. The first item must be an absolute path; it runs without a shell, has 15 s and at most 64 KB of output, and its stderr is discarded. The timeout kills only that command, so a wrapper script should `exec` the real one. When both are set, the command wins and `credentialsFile` is not read; an empty `credentialsCommand` (`""` or `[]`) counts as unset. The two are parsed differently: the command's output follows the health templates' rules (a trailing ` # comment` is dropped and spaces inside a quoted value are kept), while a `credentialsFile` is read as before (quotes stripped, every space removed, no comment handling). Keep the values free of spaces and comments and both give the same result. A failing command stops the source with exit 78 and a note that names only the command's basename and exit code, never its output. The helper is `lib/credentials.mjs`, shared with the health templates (docs/signals-health.md, "Credentials").
2. **Copy the templates** and set the owners. `--comms` is the runner (or thread) that handles mail and invites. `--home` is the one that handles calendar changes.
   ```sh
   signals-templates/fastmail/install --signals ~/.bb-studio/plugins/studio/signals \
     --comms run_<comms runner> --home run_<home runner> \
     --user-name "<first name>" --timezone America/New_York
   ```
   This creates `sources/fastmail-mail/` and `sources/fastmail-calendar/`, each with its own copy of `lib/`. Run it again later to upgrade: it replaces the scripts and `lib/`, and keeps `source.json`, `settings.json` and `state/`. Pass `--reset-config` to rewrite the two config files.
3. **Check the settings** in each `settings.json`:
   - `userName`: used in Jev's question ("Does this need <name>?").
   - `commsOwner`, `homeOwner`: the wake targets. The installer sets them.
   - `myAddresses`: extra addresses of yours (aliases), lowercase. The CalDAV username always counts. The mail source also learns your From addresses from Sent.
   - Mail: `knownAddresses`, `knownDomains` (always wake Comms), `dropSenders` (regexes for senders to drop), `mailLink` (the web link template).
   - Calendar: `timezone` (for all-day and floating times and the summaries), `calendars` (names or hrefs to watch; empty means all event calendars), `soonMinutes` (10), `soonCards` (true), `invites` (`"wake"` wakes Comms; `"card"` publishes an invite card with Accept, Maybe and Decline).
   - The quiet hours are in `source.json`.
4. **Turn them on** from the Signals page.
5. **Check** them with the live check below, then watch the Signals page's recent-events log for a day.

## What the rules do

The rules script reads the batch plus `settings.json` and `state/correspondents.json`. It makes no network calls.

**Mail** (`mail.new`), first match wins:

| When | Result |
|---|---|
| sent by you (From is one of your addresses) | drop |
| a reply in a thread where you've written, unless a machine sent it (Auto-Submitted, Precedence bulk/junk, a no-reply sender) | wake Comms, normal |
| automated: Auto-Submitted, Precedence bulk/list/junk, a no-reply sender (`noreply`, `notifications`, `news`, …), a `dropSenders` match, List-Id, List-Unsubscribe, X-Auto-Response-Suppress | drop (the note gives the reason) |
| someone you've sent mail to (`state/correspondents.json`: the recipients of your last 2,000 sent messages, refreshed daily and on every message you send), or in `knownAddresses` / `knownDomains` | wake Comms, normal |
| anyone else | ask Jev "Does this need <name>?" (wake, digest or drop); fallback digest |

**Calendar**:

| Event | Result |
|---|---|
| `cal.soon` (starts within 10 minutes) with an https call link | card, urgent: kind `event`, "<title> in N min"; its primary **Join** is the call link, opened on the device showing the card; the feed's own Snooze |
| `cal.soon` without a call link | drop (nothing to join; Home was already woken for it within 2 h) |
| `cal.invite` (someone else's event with you as an attendee who hasn't answered) | wake Comms (urgent within 2 h); or, with `invites: "card"`, an invite card answered by `actions/answer-invite` |
| `cal.new`, `cal.changed`, `cal.cancelled` starting (at the new or the old time) within 24 h | wake Home, urgent within 2 h |
| the same, later than 24 h or already over | digest |
| an event you declined changed | digest |

## "Starts in 10 minutes"

The calendar poll source runs every 60 s. Each run asks every calendar for
events in the next `soonMinutes` + 30 s, using a server-side `expand`, so
recurring meetings count too. For each timed, not cancelled, not declined
instance, it prints `cal.soon` with the id `soon:<uid>:<start>`. The same
instance prints the same id on each run until it starts. Signals drops the
repeats, so there is one card per meeting. The rules turn it into the template
card, but only for events with an https call link.

The card's primary, **Join**, is the call link itself. The feed allows a
link primary for this case only: a card of kind `event` with an https link.
The app (desktop or phone) opens the link on the device showing the card and
marks the card done. Nothing goes back to Signals, so there's no action
script. The feed draws its own Snooze.

## The invite helper

`sources/fastmail-calendar/invite` is a CLI that Comms and other agents can use
with the same credentials:

```sh
invite list [--days 60]                                   # invites waiting for an answer, JSON
invite answer <uid> accept|decline|tentative [--href <href>] [--recurrence-id <ms or ISO time>] [--dry-run]
```

It prints one JSON object (`{"ok": true, …}` or `{"ok": false, "error": …}`).
It exits 0 on success, 1 on a failure and 78 when credentials are missing or
refused. `cal.invite` events carry `data.uid` and `data.href` for it. The card
action `actions/answer-invite` uses the same code. Its note says who gets the
reply ("Accepted; <organizer> gets the reply"). An event you organize, or one
that's gone, fails the card with the reason.

What an answer changes:

- Only your own ATTENDEE line changes, matched on your address (mailto:,
  case-insensitive). It must sit directly in the target VEVENT, never in a
  VALARM. Every other line is written back byte for byte.
- Without `--recurrence-id`, the answer covers the whole series, or a one-off
  event. It changes the master VEVENT (no RECURRENCE-ID) only, so an occurrence
  you answered on its own keeps its answer.
- With `--recurrence-id`, the answer covers that occurrence. It changes the
  occurrence's override, or adds one copied from the master. A `cal.invite`
  for a single occurrence carries `data.recurrenceId`, and the card answers
  just that occurrence.
- The PUT carries `If-Match` with the ETag just read. If the event changed in
  between (HTTP 412), the helper reads it again and tries once more. A second
  conflict fails with "the event kept changing". With no ETag, it doesn't
  write.

## Events

`mail.new` data: `emailId`, `threadId`, `messageId`, `inReplyTo`, `subject`,
`preview`, `to`, `cc`, `mailboxRoles`, `listId`, `listUnsubscribe`,
`autoSubmitted`, `precedence`, `autoResponseSuppress`, `hasAttachment`,
`isFromMe`, `repliesToMyThread`. Its summary is "<from>: <subject> — <preview>".
The link opens the thread in Fastmail's web app.

`cal.*` data: `uid`, `href`, `calendar`, `calendarHref`, `start`, `end` (ms),
`allDay`, `timeZone`, `location`, `conference` (the first Zoom, Meet, Teams,
Webex, Whereby, Jitsi, Around, Chime or FaceTime link), `organizer`,
`attendees` (up to 25: name, address, status), `attendeeCount`, `myStatus`
(`accepted` | `declined` | `tentative` | `none` | null), `iAmOrganizer`,
`needsAnswer`, `status`, `sequence` and `recurring`. `cal.changed` adds
`previous` {summary, start, end}. `cal.cancelled` for a deleted event adds
`removed: true`. `cal.soon` adds `minutes`.

Event ids are built from content: `mail:<emailId>`,
`cal:<uid>:<fingerprint>`, `cal:<uid>:cancelled:<start>` and
`soon:<uid>:<start>`. The fingerprint covers the title, times, status,
location, call link, sequence and the attendee list. It does not cover anyone's
answer, so your own Accept or a colleague's reply never shows up as a change.
A replay after a restart prints the same ids, and Signals drops them.

## Where credentials can go

The scripts send credentials only to Fastmail:

- `sessionUrl` and `caldavUrl` must be https on a fastmail.com host. Loopback
  addresses are also allowed, for the test server.
- A JMAP session's `apiUrl`, `eventSourceUrl`, `downloadUrl` and `uploadUrl`
  must be on the session's own origin, or on an https host of fastmail.com or Fastmail's content domain, fastmailusercontent.com.
- Every CalDAV href must resolve to the CalDAV server's origin. That covers
  settings, the server's XML, `--href` and a card's `event.data.href`.
  Absolute and protocol-relative hrefs to anywhere else are refused before any
  request is made.
- Authenticated requests don't follow redirects.
- A refused session or setting stops the source with exit 78. A foreign href
  in the server's XML is skipped and logged.

## State the scripts keep

All of it lives under the source folder's `state/`, which Signals doesn't
touch. The folder is created 0700 and its files 0600. Personal data stays in the data folder:

- `fastmail-mail/state/correspondents.json`: the addresses you've written to, and your own From addresses.
- `fastmail-calendar/state/calendar-index.json`: the last-seen version of each changed event, so the source can tell new from changed and say what a deleted event was. Ended one-off events are dropped after 7 days.

The cursor (Signals' `cursor.json`) holds the JMAP Email state for mail, and
the CalDAV sync token per calendar for the calendar source. A first run, or a
calendar added later, starts from now and prints nothing for existing data.
An expired state or token also starts from now, and the source's log says so.

## Failures

- Credentials missing, or refused (401/403): a status line with the reason, then exit 78. Signals stops the source and raises a "down" alert. Fix the env file, then restart the source from the Signals page.
- A network error on the push source: it reconnects with a back-off of 1 s doubling to 5 min, reset after 10 minutes connected. A stream with no ping for 100 s counts as dead. It prints `{"status":"connected"}` every 60 s while healthy.
- A mail sync that fails (other than on auth) keeps the old cursor and tries again with a back-off of 2 s doubling to 5 min, so mail isn't stranded until the next push. More than 20 pages of changes run another pass at once.
- Signals stops the push source by closing its stdin: the source exits at once (and on SIGTERM), so it never outlives Studio.
- Other poll failures: exit 1. The next run retries, and three failures in a row raise an alert.

## Tests

```sh
cd plugins/packages/bb-studio/signals-templates/fastmail
node --test test/*.test.mjs
```

- `test/security.test.mjs`: the URL pinning (hostile hrefs and JMAP sessions never get a request with credentials), `setPartstat`'s scope (a VALARM's ATTENDEE, another attendee, a folded UID, a series with overrides and a new override), call-link validation, state file permissions and bad `dropSenders` patterns.
- `test/unit.test.mjs`: the iCalendar parser (folding, quoted params, time zones, all-day, durations, call links), `setPartstat`, the CalDAV XML reader, the SSE parser, `toMailEvent`, the mail and calendar rules, and change classification (new, invite, changed, replay, cancelled, deleted).
- `test/e2e.test.mjs`: installs the templates into a scratch folder and runs the real scripts against `test/mock-fastmail.mjs`, a fake JMAP (session, API, EventSource) and CalDAV server. It runs them the way signals.md describes (`test/harness.mjs`): push streaming with a restart from the cursor, rules routing, exit 78 on a missing or refused credential or a failing `credentialsCommand`, credentials from a command, an expired state, the poll cursor, invites accepted through the card action and the CLI, a moved or deleted event, hostile hrefs (from the server's XML, `--href` and a card's event) and a hostile JMAP session (a second server checks that nothing reaches it), ETag conflicts, and answering one occurrence of a series.
- `src/signals/fastmail.e2e.test.ts` (vitest, in `pnpm test`): the same templates through the real Signals core and feed. Mail from a known person wakes the staged Comms runner's thread, a newsletter drops, and a stranger goes to a staged Jev and lands in the digest. A new event within 2 h wakes Home. The "starts soon" card's primary is its call link (a link the app opens and closes, never sent to Signals), and the invite card's Accept answers through CalDAV. Stopping Signals closes the push script's stdin, and it exits.

These tests run with `node --test`, not with the package's vitest suite, which covers `src/` only.

### Live check (the real account)

`test/live-check.mjs` prints only statuses, capability names and counts:

```sh
node test/live-check.mjs mail --dir <signals>/sources/fastmail-mail          # read-only
node test/live-check.mjs calendar --dir <signals>/sources/fastmail-calendar  # read-only
node test/live-check.mjs invite-roundtrip --calendar <name or number> --dir …  # writes, then deletes
```

`invite-roundtrip` creates a test event 30 days out. Its organizer is made up
(`organizer@example.invalid`), and `SCHEDULE-AGENT=CLIENT` keeps the server
from sending any mail. It accepts the event through the helper, checks the
stored PARTSTAT, and deletes the event. Never point it at a real invite.

### Checklist after install

- [ ] `live-check mail`: the session works, `calendars over JMAP: false`, the EventSource opens, and a ping arrives within about 30 s.
- [ ] `live-check calendar`: PROPFIND and REPORT work, and the number of event calendars is right. Subscribed calendars are read-only, which is fine for polling.
- [ ] The Signals page shows `fastmail-mail` connected, with a heartbeat every minute, and `fastmail-calendar` running every 60 s.
- [ ] A mail from someone you've written to wakes Comms within seconds (the recent-events log shows `wake`, "known correspondent").
- [ ] A newsletter drops with its reason, and a new sender gets an `ask`.
- [ ] A reply in your own thread wakes Comms.
- [ ] An event you create for later today wakes Home. Move it to next week: a digest line.
- [ ] An event 12 minutes out gives a "starts in 10 minutes" card about two minutes later. Join opens the call on the device showing the card and closes the card, and Snooze brings it back.
- [ ] `invite list` shows your pending invites. `live-check invite-roundtrip` passes, which needs an app password with calendar write access.
- [ ] Stop and start `fastmail-mail`: mail received while it was down arrives once, with no repeats.
- [ ] Rename the token file: the source stops with a "down" alert that names the file, and starts again after the file is restored and the source restarted.
