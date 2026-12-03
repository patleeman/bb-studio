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
  scope only**, because the source reads and never writes. The mail actions
  (below) use a second token that may write; the read-only one is never used
  for them.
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
2. **Copy the templates** and set the owners. `--comms` is the runner (or thread) that handles mail (and invites, with `invites: "wake"`). `--home` is the one woken for calendar changes that no card shows.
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
   - Mail: `knownAddresses`, `knownDomains` (always wake Comms), `dropSenders` (regexes for senders to drop), `mailLink` (the web link template), `mailCards`, `mailFilter` and `mailFilters` (below), `primaryRanking` (`"history+jev"`, the default when it is missing: Signals picks each email card's primary from how you closed that sender's cards, else asks Jev, else Archive; mail the automated checks flag (bulk, no-reply, newsletters, `dropSenders`) never asks Jev, even with those filters off; `"history"` without Jev; `"off"` keeps Archive first; your own domains (`myAddresses` and the From addresses learned from Sent) never stand in for a sender; docs/signals.md, "Ranking an email's primary"). The rules read it on the next event; no restart.
   - Calendar: `timezone` (the user's clock: the meeting window's days, all-day and floating times, the summaries), `calendars` (names or hrefs to watch; empty means all event calendars), `soonMinutes` (10), `soonCards` (true), `invites` (`"card"`, the default, publishes an invite card with Accept, Maybe and Decline; `"wake"` wakes Comms instead), `meetingCards` (true: every meeting in the window is a card; below), `meetingWindowDays` (2: today and tomorrow; 1 to 14) and `skipCalendars` (names, case aside, or hrefs of watched calendars whose meetings get no meeting cards, such as a shared family calendar).
   - The quiet hours, `cardCap` and `maxEventsPerMinute` are in `source.json`. The mail source's `cardCap` is 500 (every email a card). The calendar source's is 200 and its `maxEventsPerMinute` 120: two days of meetings (recurring ones count once per instance), open invite cards, and a run that publishes the window at once all fit, with room to spare; the source itself prints at most 25 new meeting cards and 25 card changes a run, so it stays under the rate limit, and the rest come a minute later. An upgrade keeps an installed `source.json`: add these to it by hand.
4. **Turn them on** from the Signals page.
5. **Check** them with the live check below, then watch the Signals page's recent-events log for a day.

## What the rules do

The rules script reads the batch plus `settings.json` and `state/correspondents.json`. It makes no network calls.

**Mail** (`mail.new`). Two modes, chosen by `mailFilter` in `settings.json`.
With `mailCards` on, the default is `"none"`; without `mailCards`, it is
always `"rules"`.

### `mailFilter: "none"`: every email is a card

Every new email in the Inbox becomes an email card (below) with its normal
actions. There is no digest and no Jev question for mail, and nothing is
dropped but mail you sent yourself. The cards go out at once, in quiet hours
too; a card never pushes to the phone (docs/signals.md, "The results").

Comms is still woken where the rules would wake it: a reply in a thread where
you've written (unless a machine sent it), someone you've sent mail to, or
`knownAddresses` / `knownDomains` (automated mail from them doesn't count, as
in `"rules"`). The card result carries `wake` (docs/signals.md, "The rules
script"), so the card shows and Comms gets the event with the card's key. Once
that wake reached it, Comms may put one reply draft on that card with
`signals_card_draft` without waiting for Draft reply; the card then shows Send
reply. The wake waits for quiet hours to end, like any wake that isn't urgent.
If you archive, answer or close the card before then, Comms isn't woken about
it. If the card couldn't go on Home (over `cardCap`), Comms is still woken
about the mail, without a card, as without `mailCards`.

`mailFilters` turns named filters back on, one at a time, while `mailFilter`
is `"none"` (a list, empty by default; names are case-blind, unknown names are
ignored). A reply in your thread from a person passes every filter, as in
`"rules"`.

| Name | Drops (or, for `jev`, asks about) |
|---|---|
| `bulk` | mail with `Auto-Submitted` (anything but `no`), `Precedence: bulk`, `junk` or `list`, or `X-Auto-Response-Suppress` |
| `no-reply` | mail from a no-reply sender: a local part such as `noreply`, `do-not-reply`, `notifications`, `news`, `newsletter`, `marketing`, `updates`, `alerts`, `digest`, `mailer-daemon` |
| `drop-senders` | mail from a sender matching a `dropSenders` regex |
| `newsletter` | mail with `List-Id` or `List-Unsubscribe` |
| `jev` | not a drop: mail no wake is for goes to Jev, "Does this need <name>?", with card, digest and drop as the answers and the digest as the fallback, as `"rules"` asks about unknown senders |

The first four together are `"rules"`' automated-mail drop. The drop's note
names the reason ("mailing list", "no-reply sender"…).

### `mailFilter: "rules"`: the filters as before

First match wins:

| When | Result |
|---|---|
| sent by you (From is one of your addresses) | drop |
| a reply in a thread where you've written, unless a machine sent it (Auto-Submitted, Precedence bulk/junk, a no-reply sender) | wake Comms, normal |
| automated: Auto-Submitted, Precedence bulk/list/junk, a no-reply sender (`noreply`, `notifications`, `news`, …), a `dropSenders` match, List-Id, List-Unsubscribe, X-Auto-Response-Suppress | drop (the note gives the reason) |
| someone you've sent mail to (`state/correspondents.json`: the recipients of your last 2,000 sent messages, refreshed daily and on every message you send), or in `knownAddresses` / `knownDomains` | wake Comms, normal |
| anyone else | ask Jev "Does this need <name>?" (wake, digest or drop); fallback digest |

With `mailCards` on and `mailFilter: "rules"`, the two "wake Comms" rows and Jev's "It needs a
reply" answer publish an **email card** instead of waking Comms. The card acts on the message itself. It is off by
default: the card's actions need the actions token (Credentials, under Mail actions). To turn it
on:

1. Create the actions token and put it where `actionsCredentialsFile` or
   `actionsCredentialsCommand` points.
2. Run `node test/live-check.mjs mail-actions --dir <signals>/sources/fastmail-mail`. It sends
   nothing. Go on only when its last line is `ready: …` (exit 0).
3. Set `"mailCards": true` in `<signals>/sources/fastmail-mail/settings.json`. The rules read
   it on the next event; no restart. With no `mailFilter` set, this also makes every email a card
   (`"none"`, above); set `"mailFilter": "rules"` to keep the filters.

The card:

- payload: the sender, the recipients, the subject, the message's text (`data.text`: up to 3,000
  characters, newlines kept, an HTML-only message as rough text), and `mail: {emailId, threadId,
  url}`. The feed adds **Open in Fastmail** from `mail.url`.
- `replyTo`: who Send reply writes to, as `actions/mail` picks it: the message's Reply-To, else
  the sender. When Reply-To names someone else, the card says "Reply goes to …" (its reason, and
  a line under the sender on the desktop) and Send reply asks first, naming them.
- `forwardTo`: up to 20 suggestions for Forward's recipients: people you forwarded to recently, then
  the people you wrote to most recently (`state/correspondents.json`'s `recent`, from Sent), never
  the sender or you. As you type a name or address (two letters or more), Forward also lists your
  Fastmail contacts after these (the `lookup` below, through `feed.recipients.search`).
- actions: **Archive** (the primary, once the template is installed again: cards from an older
  template lead with Send reply), **Send reply**, **Forward** and **Mark read** (script actions:
  `actions/mail`, below), **Snooze** and **Won't reply** (the feed's own). Archive is the finish
  (E, the phone's swipe). Signals may move Send reply, Forward or Mark read to the front for a
  sender you usually answer that way, or one Jev picks (`primaryRanking`, above). With no draft
  yet, Send reply shows as **Draft reply**: Signals wakes Comms (the source's owner) to write one,
  and Comms hands it back with `signals_card_draft`; the card then shows the draft, with Send reply
  first.

Without `mailCards` (the default), mail that needs you wakes Comms, as before, whatever
`mailFilter` says.

### Turning "none" on for an installed source

Nothing is backfilled: only mail that arrives after the change becomes a card.

1. First, in `source.json`: `"cardCap": 500`, so the cards aren't stopped at the feed's 5.
   Signals reads `source.json` again when the Signals page reloads its sources
   (`signals.reload`) or the source is turned off and on.
2. Then, in `settings.json`: `"mailCards": true` (already on once the actions token checks out)
   and `"mailFilter": "none"` (or no `mailFilter`). Leave `mailFilters` empty, or list the filters
   to keep. The rules read it on the next event.

### Calendar


| Event | Result |
|---|---|
| `cal.meeting` (a meeting in the window with no card yet) | card, kind `event`: the meeting card (below); urgent in its last `soonMinutes` |
| `cal.sync` for a meeting card | the card moves, is raised, or closes (below) |
| `cal.soon` (starts within 10 minutes) with an https call link, for a meeting with no meeting card (`meetingCards` off, or a skipped calendar) | card, urgent: kind `event`, "<title> in N min"; its primary **Join** is the call link, opened on the device showing the card; the feed's own Snooze |
| `cal.soon` without a call link | drop (nothing to join) |
| `cal.invite` (someone else's event with you as an attendee who hasn't answered) | an invite card answered by `actions/answer-invite` (Accept, Maybe, Decline); with `invites: "wake"`, wake Comms (urgent within 2 h) |
| `cal.new`, `cal.changed`, `cal.cancelled` that a meeting card shows (a timed event in a calendar that isn't skipped, at the new or the old time in the window) | drop: its card shows the change |
| other `cal.new`, `cal.changed`, `cal.cancelled` starting (at the new or the old time) within 24 h (all-day events, skipped calendars, `meetingCards` off) | wake Home, urgent within 2 h |
| the same, later than 24 h or already over | digest |
| an event you declined changed | digest |

### Meeting cards

With `meetingCards` on (the default), Home's **Now & next** shows the
calendar: every timed meeting from now through the end of tomorrow, on the
user's clock (`timezone`; `meetingWindowDays` sets how many days), that isn't
cancelled or declined, is a card of kind `event`. Its anchor is the start, its
end is set, and the payload carries the place (or the call link when there's
no place), the attendees with their answers, and the calendar's name. Its
actions are **Open in Fastmail** (`calendarLink`), **Join** (the call link,
when there is one), the feed's Snooze and **Won't go**. It leaves at its end
(`expiresAt` is the end): an ended meeting closes as expired, with no Handled
row.

The source keeps the cards in step on **every** poll, not only when CalDAV
reports a change: each run reads the window with a server-side `expand` (one
REPORT per calendar), so each instance of a recurring meeting is its own card,
and compares it with the meeting cards in `cards.json`:

| In the window | The card |
|---|---|
| a meeting with no card (new in Fastmail, or a new day brought it into the window) | published at once (`cal.meeting`) |
| moved, within the window | published again in place: the new time, anchor and expiry |
| retitled, a new place, or moved to another calendar | published again in place |
| in its last `soonMinutes` | raised (urgent, which the feed shows as high) once, with **Join** first; Join closes the card as done when tapped. This is the "starts soon" card: there is no second one |
| moved out of the window (next week), made all-day, or moved to a skipped calendar | closed as `moved`, note "in Fastmail" |
| cancelled (`STATUS:CANCELLED`, an EXDATE, a series shortened) or deleted | closed as `cancelled`, note "in Fastmail" |
| declined | closed as `declined`, note "in Fastmail" |
| ended | nothing: it expires at its end |

Each close adds a Handled row ("Cancelled in Fastmail: Standup"); moves and
the soon promotion don't. A card whose instance is no longer in the window is
looked up (a multiget, a GET for any the multiget didn't answer, and a search
by UID in the other calendars) to tell how it went: cancelled or deleted,
declined, or else moved out (closed as `moved`). That includes a calendar
added to `skipCalendars`, a smaller `meetingWindowDays`, and a recurring
meeting whose series moved as a whole (the old instance's card closes as
moved and the new instance gets a card). One case stays open: a single event
whose calendar was read and whose time is still in the window, which the
range didn't list (a server hiccup must not close cards).

Some cases the source decides without asking:

- **One card per instance.** An instance is its UID and recurrence id. A
  single event made recurring, or a series made single, keeps its card: the
  card is matched by UID and start and re-keyed in place.
- **cards.json is the truth.** An instance with no open card and no closed
  one in `cards.json` (its `closed` list: the last 3 days) is printed again on
  the next poll, under a new id (`meet:<hash>:<start>:<n>`). So a card that
  never reached Home, over the rate limit or the `cardCap`, isn't lost. The
  source waits 45 s after a print for Signals to list it
  (`state/meetings.json`); a card change that didn't take is printed again
  the same way. Meeting events come first in a poll's output, so a bulk
  calendar change can't push them over the rate limit.
- **Closes.** A card the user closed (Won't go, Join) stays closed, matched
  by UID and recurrence id, unless the meeting moves to another day. A card
  the source closed (cancelled, declined, moved out) gets a new card when its
  meeting comes back (accepted again, restored).
- **Invites.** While an invite waits for your answer on its invite card, it
  has no meeting card. Once you answer (on the card or in Fastmail), the
  invite card closes and the meeting card comes on the next poll. With
  `invites: "wake"` (no invite card), the meeting card shows at once. An
  invite answered in its last minutes may already have a "starts soon" card:
  the meeting card closes it as it goes out (`resolves`, no Handled row).
- **All-day events are left out.** Home V1 draws a meeting row with its start
  time and treats a start anchor as "now" while it runs, so an all-day event
  would show at midnight and sit in the title-bar heads-up all day. They come
  back when Home can show a day row; until then their changes wake Home as
  before.
- **Skipped calendars** (`skipCalendars`) aren't read for the window. Their
  meetings keep the old behaviour: the "starts soon" card and Home wakes.

With `meetingCards` off, nothing of this runs, and the calendar behaves as
before: "starts soon" cards for meetings with a call link, and Home wakes for
changes within 24 h.

The Home wake's note (for the changes no meeting card shows) says what Home should do with its own Now & next item:
"moved in Fastmail: update your Now & next item to the new time", "cancelled in
Fastmail: close your Now & next item", or "changed in Fastmail: update your Now
& next item if it shows this meeting". Signals puts the note in each event of
the wake's data block (`note`).

## Changes made in Fastmail

What you do to mail or an event in Fastmail (the web app, the phone app, any
other client) reaches the cards these sources published. Signals writes the
source's open cards to `cards.json` in the source folder (docs/signals.md,
"cards.json"); each source checks them against what changed and prints a
`mail.sync` or `cal.sync` event for each card that needs a change. The rules
turn it into an `update` of that card. The event is logged on the Signals page
as `drop` with a note such as "archived in Fastmail".

Each card carries a `ref` with what its source needs to find it again: for
an email card the message and thread ids, its mailboxes when it came and the
subject; for a calendar card the event's uid, href, calendar, recurrence id,
start, end, title and a hash of its place. No bodies, addresses or attendees.
Cards published before `ref` existed have none and aren't checked.

Only this source's open cards are touched: never a card the user already
closed, one with an action running (that action settles it), or another
publisher's item. The sources only read: the mail source uses the read-only
token, the calendar source reads CalDAV.

**Email cards** (keyed by the message, `mail:<emailId>`; replies are matched on
the thread). Email/changes' `created`, `updated` and `destroyed` lists decide
which cards to look at:

| In Fastmail | The card |
|---|---|
| read (`$seen`) while the card is unread | marked read; stays open |
| moved to Archive, or left in no mailbox but Sent or All Mail | closed as `archived`, note "in Fastmail" |
| moved to Trash, or destroyed | closed as `deleted`, note "in Fastmail" |
| moved to Junk | closed as `junk`, note "in Fastmail" |
| moved to another folder (say Receipts) | closed as `filed`, note "in Receipts in Fastmail" |
| snoozed (the Snoozed mailbox, by role or name) | the card is snoozed until the message's wake time, when the session offers Fastmail's snooze extension and the time is known; otherwise it stays open. The card wakes when the message does; a message woken early by hand leaves the card snoozed until its time. |
| a message from you in Sent (not a draft) on the card's thread, at or after the card's message, to the card's sender or Reply-To | closed as `replied`, note "in Fastmail" |
| one to someone else whose In-Reply-To or References name the card's message | closed as `forwarded` when its subject starts with "Fwd:", else `replied` |

A message to someone else on the thread that names neither is no change. "Out
of the Inbox" is judged against the mailboxes the card's message had when the
card came: a message a Fastmail rule filed straight to a folder closes only
when it moves again.

**Calendar cards** (the "starts soon" card and the invite card; matched by the
event's href and uid, and an occurrence by its recurrence id; meeting cards are
checked against the window on every run instead, above). The objects that
changed since the last sync token decide which cards to look at:

| In Fastmail | The card |
|---|---|
| moved (a new start or end) | the card is published again in place: the new time, its anchor in Now & next (which follows the payload's start and end) and, for the soon card, its expiry and "in N min" |
| moved more than 2 h away, or already over (soon card) | closed as `moved` |
| moved to another calendar (gone from one, the same uid in another, in one sync or found on a resync) | the same event: published again in place with its new href; never cancelled, and Home isn't told of a cancel |
| retitled or a new place (edited) | published again in place |
| cancelled (`STATUS:CANCELLED`, an EXDATE for the occurrence, a series shortened by its RRULE's UNTIL or COUNT to end before the occurrence) or deleted | closed as `cancelled`, note "in Fastmail" |
| an invite answered (your PARTSTAT is now accepted, declined or tentative) | the invite card closes as `accepted`, `declined` or `tentative` |
| a meeting with a soon card declined | the soon card closes as `declined` |

A moved meeting with an open soon card gets no second soon card at its new
time: the open one is updated. Every close adds a Handled row, such as
"Archived in Fastmail: Friend: Photos" or "Cancelled in Fastmail: Standup in 7 min".

**Home's own meeting items.** With meeting cards on, the Home runner no
longer publishes meetings: the calendar source does, and it isn't woken for
changes a meeting card shows. Items Home published before stay its own;
Signals never edits them. For the changes no card shows (all-day events,
skipped calendars, `meetingCards` off), `cal.changed` and `cal.cancelled` wake
Home as before (within 24 h of the new or the old time), and the note tells
Home what to do (above).

**Resync.** When the server can't calculate Email changes from the saved state
(`cannotCalculateChanges`), the mail source starts from now and checks every
open email card against Fastmail: the message's mailboxes and keywords, and its
thread for a reply. When a calendar's CalDAV sync token expired, the calendar
source starts that calendar from now and checks every open card of it: a
multiget of the cards' objects, then a GET for any the multiget didn't answer
(only a 404 or 410 counts as deleted), and for a card whose object is gone, a
search by uid in every watched calendar. The same rules apply, and the log says
how many open cards it checked. New mail or events from the lost window are
still skipped.

## "Starts in 10 minutes"

With meeting cards on, a meeting's own card is raised in its last minutes
(above), and this card is only for meetings with no meeting card (skipped
calendars, invites still waiting on their invite card, `meetingCards` off).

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

## Mail actions

`sources/fastmail-mail/actions/mail` acts on one message, with no agent, the
moment the user taps: **send** (a drafted reply), **forward** (the message, to
someone), **archive** (the thread) and **read** (mark the thread read). It also
answers Forward's **lookup** of your contacts as you type (below).

```sh
echo '{"action":"archive","key":"mail:M1","email":{"emailId":"M1"}}' | actions/mail archive
```

**Input** (argv[2] is the action; stdin is one JSON object):

| Field | For | Meaning |
|---|---|---|
| `key` | send, forward | A stable id for this one action (a feed card's key). The new message's Message-ID is made from it. |
| `email.emailId` | all | The JMAP Email id (a `mail.new` event's `data.emailId`). |
| `email.expectFrom` | send, forward | The sender the user saw. A message from someone else is refused and nothing is sent. |
| `reply.body` | send | The reply text (the user's edited draft). Empty is refused. |
| `reply.subject`, `reply.to`, `reply.cc` | send | Optional. `to` and `cc` are `[{name?, address}]` or `"a@x, b@y"`; the default is the message's Reply-To, else its From. The subject defaults to `Re: <subject>`. |
| `forward.to` | forward | 1 to 20 people, as above. |
| `forward.note` | forward | Optional text above the forwarded message. |

A feed card's shape works too: `item.key`, `item.payload.mail.emailId`,
`item.payload.from.address`, `item.payload.draft` and the edits
`draft.body`, `draft.subject`, `forward.to`, `forward.note`
(`lib/mail-actions.mjs`, `actionInput`). The plain fields win.

**Output:** `{"ok": true|false, "note": "...", "outcome": "..."}` on stdout, exit
0 on success and 1 on failure. The note is one line for the card: "Sent to
sam@example.com", "Archived", "Already read", or why it failed. `outcome` is
`sent`, `forwarded`, `archived` or `read`, or `already_` plus one of those when
nothing had to change. A send that failed or wasn't confirmed is never
`ok: true`.

What each does:

- **archive:** every message of the thread that is in the Inbox moves to the
  Archive (`Email/set` mailboxIds patch). Nothing in the Inbox: "Already
  archived", and nothing is written.
- **read:** every unread message of the thread gets `$seen`. It stays in the
  Inbox.
- **send:** one `Email/set` create in Drafts plus an `EmailSubmission/set` with
  `onSuccessUpdateEmail` that files it in Sent, in one request. It goes out from
  the identity the message was addressed to (else the account's own), with
  In-Reply-To and References, so it threads. The original gets `$answered`. If
  the submission is refused, the draft is deleted again and the note gives
  Fastmail's reason.
- **forward:** inline, as Fastmail's own Forward does: the note, a "Forwarded
  message" block (From, Date, Subject, To, Cc), then the message's text (an
  HTML-only message as rough text). Its attachments go along by blob, without
  being downloaded. The subject is `Fwd: <subject>`; the original gets
  `$forwarded`.
- **Snooze** is not here. Fastmail's public JMAP API has no snooze: the
  session lists no snooze capability, and the JMAP snooze extension
  (`urn:ietf:params:jmap:mail:snooze`) is an expired IETF draft. The feed's own
  Snooze is the only one. `live-check mail-actions` reports it if Fastmail ever
  adds the capability.

**Never twice.** Archive and read look first and change only what still needs
it, so a second tap does nothing. Send and forward stamp the new message with a
Message-ID made from the key, the message and (for a forward) the recipients.
Before sending, they look for it among the newest 200 messages in Sent and in
Drafts. This is a folder lookup, not a search, because the search index can lag
behind a send that just happened. Found and sent: "Already sent", and nothing
goes out. Found as a draft (left by a run that died): the draft is deleted and
the reply is sent fresh. A lock file in `state/` makes a second run for the same
message wait for the first one (up to 8 s), then find the message sent. The
same forward to someone else is a new forward.

**Time limits.** Each request has 10 s and the whole action 25 s, under
Signals' 30 s, so the card always gets a note. A send that ran out of time says
the reply may have gone out, and that Try again checks Sent first.

**Credentials.** The actions use their own token, from the mail source's
`settings.json`: `actionsCredentialsCommand` (an argv, as `credentialsCommand`;
it wins) or `actionsCredentialsFile` (default
`~/.config/staff/fastmail-actions.env`), key `actionsTokenKey` (default
`FASTMAIL_ACTIONS_TOKEN`). In Fastmail → Settings → Privacy & Security → API
tokens, create a token with **Email** (not read-only) and **Email submission**.
Archive and read need a writable account; send and forward also need
submission. A missing, read-only or refused token fails the card with what to
create, before anything is written. Check a new token with
`node test/live-check.mjs mail-actions --dir <signals>/sources/fastmail-mail`.
It is read-only and sends nothing.

## Contacts lookup

While you type in Forward's field (desktop panel or phone sheet), the feed
asks the card's publisher for matching people: `feed.recipients.search`, which
Signals runs as `actions/mail lookup` with
`{"lookup": {"kind": "recipients", "query": "…"}}` on stdin. The card's
suggestions (`forwardTo`) stay first; contacts follow, at most 8 listed in all.
The clients wait 250 ms after the last key and look up only from two letters on.

```sh
echo '{"action":"lookup","lookup":{"kind":"recipients","query":"ines"}}' | actions/mail lookup
```

- **Over JMAP for Contacts (RFC 9610):** one request with `ContactCard/query`
  (`{"operator": "OR", "conditions": [{"name": q}, {"email": q}]}`, limit 20)
  and `ContactCard/get` of `name` and `emails` by back-reference. A server
  that refuses that filter is asked again with the free-text one
  (`{"text": q}`). Names come from `name.full`, else the name's components;
  each address of a card is one person, preferred first, and only addresses
  the feed takes (one `@`, a dot after it) are kept. A name or address that
  starts with the query comes first.
- **Output:** `{"ok": true, "available": true, "people": [{"name"?, "address"}], "note": null}`,
  at most 20 people, names and addresses only. When the token's session has no
  `urn:ietf:params:jmap:contacts`, `available` is false and the note says the
  token needs the Contacts scope; the clients then stop asking for that card
  and show the note under the field.
- **Token:** the actions token (as for the other actions), never the mail
  source's read-only one. A token with full scope includes Contacts.
- **Nothing kept:** no cache, and the source log says only how many were
  found, never the query or who.
- **Limits:** 6 s a request and 8 s in all inside the script; Signals stops a
  lookup at 10 s and never holds one behind the card's running action (a
  lookup only reads). At most two run per card: a newer query stops the
  oldest, which answers `busy`, and the clients keep their last people and
  ask once more after 300 ms. The people found stay listed while the next
  lookup runs. The feed keeps only valid addresses, once each, at most 20.

## Events

`mail.new` data: `emailId`, `threadId`, `messageId`, `inReplyTo`, `subject`,
`preview`, `text` (the message's text, up to 3,000 characters), `to`, `cc`, `mailboxRoles`, `listId`, `listUnsubscribe`,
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

`mail.sync` data: `card` (the card's event id), `change` (`read`, `archived`,
`deleted`, `replied`), `emailId`, `threadId`. Its summary is "<Change> in
Fastmail: <subject>". `cal.sync` data: `card`, `cardKind` (`cal.soon` or
`cal.invite`), `change` (`moved`, `edited`, `cancelled`, `answered`,
`declined`), the event as it is now (the `cal.*` fields, plus `title` and, for a
soon card, `minutes`), and `previous` {start, end} as the card showed them.

Event ids are built from content: `mail:<emailId>`,
`cal:<uid>:<fingerprint>`, `cal:<uid>:cancelled:<start>`,
`soon:<uid>:<start>`, `mailsync:<card>:<change>` (a read adds the Email state,
so a read after an unread counts again) and
`calsync:<card hash>:<change>:<ETag hash>`. The fingerprint covers the title, times, status,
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

- `fastmail-mail/state/correspondents.json`: the addresses you've written to, your own From addresses, and `recent`: the last 200 people you sent to (name, address, when, and whether it was a forward), for Forward's suggestions.
- `fastmail-mail/state/*.lock`: held while a reply or forward is being sent (no content; gone when it ends, stale after 2 minutes).
- `fastmail-calendar/state/calendar-index.json`: the last-seen version of each changed event, so the source can tell new from changed and say what a deleted event was (and how far a series moved, for an occurrence's card). Ended one-off events are dropped after 7 days.

`cards.json` in each source folder is Signals', not the scripts': the open cards
(written 0600), which the sources only read.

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
- `test/unit.test.mjs`: the iCalendar parser (folding, quoted params, time zones, all-day, durations, call links, EXDATE), `setPartstat`, the CalDAV XML reader, the SSE parser, `toMailEvent`, the mail and calendar rules, and change classification (new, invite, changed, replay, cancelled, deleted). For changes made in Fastmail: reading `cards.json`, the sync events, what each card's change is (moved, edited, cancelled, gone, answered, declined; an occurrence through its override, an EXDATE or a moved series; an event moved to another calendar is edited, never cancelled), a series shortened by UNTIL (a date or a time) or COUNT (daily, with an interval, weekly on several days), where a message went (Trash, Junk, Archive, only Sent/All, Snoozed, another folder, or a card that came filed), the email card's `ref` (ids and the subject only), and the `mail.sync` and `cal.sync` rules (read, close, `junk`, `filed` with the folder, `forwarded`, snooze with or without a wake time, publish again, a soon card moved past 2 h), and Home's notes.
- `test/mail-actions.test.mjs`: the mail action script against the fake server, which takes writes the way Fastmail does (`Email/set` patches and creates, `EmailSubmission/set` with creation references and `onSuccessUpdateEmail`, `Identity/get`; `accountReadOnly` for the read-only token, `unknownMethod` without the submission capability). Archive and read act once; send and forward go out once across retries, a second run at the same time, a submission Fastmail took but answered too late, and a draft left behind; a refused submission leaves no draft and is never `ok`; a card whose sender doesn't match sends nothing; no, read-only or refused tokens write nothing; slow answers end in a note within the limit.
- `test/contacts.test.mjs`: the contacts lookup against the fake server's `ContactCard/query` and `/get` (RFC 9610 filters, OR, back-references; contacts only for the writable token, and hooks for a token without them and a server that takes only the free-text filter). People by name and by address, at most 20, names and addresses only, nothing written; nothing typed asks nothing; no contacts capability answers `available: false` with a note; the read-only token and a missing token look up nothing; a slow server ends in a note within the limit.
- `test/meetings.test.mjs`: meeting cards. The window on the user's clock (New York, UTC, Tokyo, an unknown zone; `meetingWindowDays` 1 and 7; across the DST changes in New York and Chile's skipped midnight); a run against a fake CalDAV that expands like a server: one card per timed meeting in the window (not all-day, declined, cancelled, over or later), each id printed once; the day rolling over brings Friday in at Thursday 00:00 with no change in CalDAV; a recurring meeting is one card per instance, and an override's cancel, an override's move and an EXDATE reach only their instance; moved within the window, renamed, moved out, declined and deleted; an ended meeting is left to expire; cards.json as the truth (a print that never reached Home goes again on the next poll under a new id, and so does a card change that didn't take); a card the user closed stays closed unless its meeting moves to another day, one the source closed comes back with its meeting; a single event made recurring and back keeps its card, re-keyed; an open card outside the window closes (a calendar now skipped, a smaller window) while one the range merely missed stays; an invite answered in its last minutes closes its "starts soon" card; the soon promotion (once; a meeting first seen in its last minutes goes out raised); invites waiting on an invite card; skipped calendars (by name or href). The rules: the meeting card's payload, actions, expiry and `ref`; each `cal.sync` change; changes a card shows don't wake Home.
- `test/e2e.test.mjs`: installs the templates into a scratch folder and runs the real scripts against `test/mock-fastmail.mjs`, a fake JMAP (session, API, EventSource) and CalDAV server. It runs them the way signals.md describes (`test/harness.mjs`): push streaming with a restart from the cursor, rules routing, exit 78 on a missing or refused credential or a failing `credentialsCommand`, credentials from a command, an expired state, the poll cursor, invites accepted through the card action and the CLI, a moved or deleted event, hostile hrefs (from the server's XML, `--href` and a card's event) and a hostile JMAP session (a second server checks that nothing reaches it), ETag conflicts, and answering one occurrence of a series. With a `cards.json`: mail read, archived, trashed, destroyed and replied to (a draft that is then sent) in Fastmail becomes `mail.sync`, and a card with an action running is left alone; Junk, a Receipts folder, Snoozed with a wake time (the fake server's snooze extension) and only Sent close or snooze their cards, and Snoozed with no wake time leaves its card; a reply counts only to the card's sender or Reply-To or naming its message, a forward to someone else naming it is `forwarded`, and a message to someone else naming nothing is no change; a lost Email state checks every open card; a moved meeting and an answered invite become `cal.sync`, with no second soon card; a deleted event closes its card; an expired sync token checks every open card of that calendar; an event moved to another calendar updates its card (new href), in one sync and on a resync, with no `cal.cancelled`; and `live-check sync` prints counts only and writes nothing. "Meeting cards" (its own fake server, the defaults): the first run fills the window (a daily series' instances today and tomorrow and a lunch; not next week or an all-day holiday); a move updates the card in place and wakes nobody; a move into the last minutes raises the same card with Join first and no `cal.soon`; one cancelled occurrence and a deleted event close their cards "in Fastmail"; an invite is an invite card by default and its meeting card comes once it's accepted; `live-check meetings` prints counts only and writes no state. The fake server's `Email/changes` lists created, updated and destroyed ids as RFC 8621 says, and it can forget Email states and expire sync tokens.
- `src/signals/fastmail.e2e.test.ts` (vitest, in `pnpm test`): the same templates through the real Signals core and feed. Mail from a known person wakes the staged Comms runner's thread, a newsletter drops, and a stranger goes to a staged Jev and lands in the digest. A new event within 2 h wakes Home. The "starts soon" card's primary is its call link (a link the app opens and closes, never sent to Signals), and the invite card's Accept answers through CalDAV. Stopping Signals closes the push script's stdin, and it exits. With `mailCards` on, a friend's mail is an email card: Draft reply wakes Comms and its draft comes back on the open card; Forward's field finds a contact through `feed.recipients.search` and the same script's lookup; Send reply, Forward and Archive run `actions/mail` through the feed's script runner, act on the fake Fastmail once, and close the card as `sent`, `forwarded` and `archived`. Changes made in the fake Fastmail reach the cards: read keeps the card open and read; archived, trashed and replied close it (`archived`, `deleted`, `replied`, note "in Fastmail") with a Handled row; filed to Receipts closes as `filed` "in Receipts in Fastmail"; snoozed with a wake time snoozes the card until then; `cards.json` holds only ids, state and each card's `ref` (no body, addresses, organizer or link); a forgotten Email state checks every open card. A moved meeting updates its soon card in place (time, anchor, expiry, no second card) and wakes Home with the note; a moved invite follows; one accepted in Fastmail closes as `accepted`; a move past 2 h closes the soon card as `moved`; a meeting moved to another calendar keeps its card open and its `ref` follows the new href; a deleted event closes it as `cancelled`; an expired sync token checks the calendar's open cards. With meeting cards (the defaults): a meeting there before Signals starts is a card in Now & next (anchor, end, expiry, place, attendees, calendar; Open in Fastmail, Join, Snooze, Won't go); moved an hour later, the same card moves; moved into its last minutes, the same card is raised to high with Join first, and no second card comes; cancelled, it closes as `cancelled` "in Fastmail" with a Handled row; Home is never woken. Nothing is written to Fastmail.

These tests run with `node --test`, not with the package's vitest suite, which covers `src/` only.

### Live check (the real account)

`test/live-check.mjs` prints only statuses, capability names and counts:

```sh
node test/live-check.mjs mail --dir <signals>/sources/fastmail-mail          # read-only
node test/live-check.mjs mail-actions --dir <signals>/sources/fastmail-mail  # read-only: the actions token
node test/live-check.mjs contacts --dir <signals>/sources/fastmail-mail      # read-only: the contacts lookup
node test/live-check.mjs calendar --dir <signals>/sources/fastmail-calendar  # read-only
node test/live-check.mjs sync --signals <signals>                            # read-only: the open cards against Fastmail
node test/live-check.mjs meetings --signals <signals>                        # read-only: the meeting window against cards.json
node test/live-check.mjs invite-roundtrip --calendar <name or number> --dir …  # writes, then deletes
```

`contacts` uses the actions token: it prints whether the session offers JMAP
contacts and how many people a lookup finds (`--query <text>`, default `a`),
never a name, address or the query. Exit 78 when the token has no contacts.

`sync` reads the open cards Signals listed in each installed source's
`cards.json` and checks each against Fastmail as a resync would, with the
read-only token and CalDAV reads. It prints two lines, for example
`mail: open cards checked: 3; would change: 1 (archived 1)`, and never a subject,
title or address. It changes nothing: the next change in Fastmail, or a resync,
applies what it found.

`meetings` reads the calendar source's meeting window as a run does (one
range REPORT per calendar not skipped, then reads for any card whose meeting
left the window) and compares it with the meeting cards in its `cards.json`.
It prints three lines of counts, for example
`meetings: events in the window: 9; open meeting cards: 7` and
`meetings: cards it would publish: 2; changes it would make: 1 (moved 1)`. It
writes nothing, not even `state/meetings.json`, and prints no title or
address.

`invite-roundtrip` creates a test event 30 days out. Its organizer is made up
(`organizer@example.invalid`), and `SCHEDULE-AGENT=CLIENT` keeps the server
from sending any mail. It accepts the event through the helper, checks the
stored PARTSTAT, and deletes the event. Never point it at a real invite.

### Checklist after install

- [ ] `live-check mail`: the session works, `calendars over JMAP: false`, the EventSource opens, and a ping arrives within about 30 s.
- [ ] `live-check contacts`: `contacts capability: true` and a non-zero count for a common letter. Then Forward on an email card: typing two letters of a contact's name lists them under the card's suggestions.
- [ ] `live-check calendar`: PROPFIND and REPORT work, and the number of event calendars is right. Subscribed calendars are read-only, which is fine for polling.
- [ ] The Signals page shows `fastmail-mail` connected, with a heartbeat every minute, and `fastmail-calendar` running every 60 s.
- [ ] A mail from someone you've written to wakes Comms within seconds (the recent-events log shows `wake`, "known correspondent").
- [ ] A newsletter drops with its reason, and a new sender gets an `ask`.
- [ ] A reply in your own thread wakes Comms.
- [ ] `live-check meetings`: the count in the window matches your calendar for today and tomorrow (timed meetings you haven't declined).
- [ ] An event you create for later today is a card in Now & next within a minute, and Home isn't woken. Move it: the same card moves. Move it to next week: it closes as moved, with a Handled row.
- [ ] A meeting with a call link, 12 minutes out: about two minutes later its card is raised and Join comes first. Join opens the call on the device showing the card and closes the card, and Snooze brings it back.
- [ ] Just after midnight, tomorrow's meetings are on Home without any change in Fastmail.
- [ ] `invite list` shows your pending invites. `live-check invite-roundtrip` passes, which needs an app password with calendar write access.
- [ ] Stop and start `fastmail-mail`: mail received while it was down arrives once, with no repeats.
- [ ] Rename the token file: the source stops with a "down" alert that names the file, and starts again after the file is restored and the source restarted.
