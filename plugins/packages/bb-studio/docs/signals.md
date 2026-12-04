# Signals: the source, rules and action script contract

Signals turns things that happen outside Studio (new mail, a calendar change,
a server alert) into feed items within seconds. Small scripts notice events;
a rules script decides what each one becomes; an agent wakes only when a rule
asks for one. This file is the contract a script author builds against. The
code is `src/signals/`; a working fake source is `signals-templates/example/`.

## Folder layout

Signals only runs scripts from its data folder, as the user Studio runs as:

```
<Studio data dir>/signals/          on BB Studio: ~/.bb-studio/plugins/studio/signals
  sources/<source-id>/              one folder per source; the id is [a-z0-9][a-z0-9-]{0,39}
    source.json                     the config (below)
    source                          the source script (any name; config "command")
    rules                           the rules script (optional; config "rules")
    actions/<name>                  action scripts for template cards (optional)
    cursor.json                     the saved position; written by Signals only
    cards.json                      the source's open and recently closed cards, for its scripts; written by Signals only
  logs/<source-id>.log              the scripts' stderr, capped at 256 KB (one older copy, .log.1)
```

- Every script is an executable file inside its source folder (`chmod +x`, a
  `#!` line). A path that leaves the folder (`..`, an absolute path, a symlink
  out) is refused.
- Scripts run with the source folder as the working directory. Signals spawns
  them directly with an argument array, never through a shell.
- Secrets: each script loads its own credentials (for example from its own
  env file under `~/.config`). Signals never reads, logs or stores them, and
  passes no secrets in the environment. Keep env files out of the source
  folder.
- To install a template: copy `signals-templates/<name>/` to
  `sources/<id>/`, edit `source.json`, then turn it on on the Signals page.

## source.json

```json
{
  "name": "Example",
  "mode": "poll",
  "command": ["source", "--flag"],
  "interval": 60,
  "timeout": 30,
  "rules": "rules",
  "owner": "run_abc123",
  "bot": "bot_abc123",
  "quietHours": { "start": "22:00", "end": "07:00", "timezone": "America/New_York" },
  "silentAfter": 21600,
  "maxEventsPerMinute": 60,
  "cardCap": 5,
  "enabled": true,
  "filters": [{ "id": "mail", "name": "Email", "icon": "Mail", "match": { "kind": "email" } }]
}
```

| Field | Type | Default | Meaning |
|---|---|---|---|
| `name` | string ≤ 80 | the id | Shown on the Signals page and in cards. |
| `mode` | `"push"` \| `"poll"` | required | Push: long-running, restarted with back-off. Poll: run every `interval` seconds. |
| `command` | string[] (1–20) | required | `command[0]` is the script, relative to the source folder; the rest are its arguments, passed as-is. |
| `interval` | seconds, 30–86400 | 300 | Poll only: time between the end of one run and the start of the next. |
| `timeout` | seconds, 5–3600 | 60 | Poll only: a run still going after this is killed (SIGTERM, then SIGKILL after 5 s). |
| `rules` | string | none | The rules script, relative to the folder. Without one, every event gets the default. |
| `owner` | `run_…` \| `thr_…` | none | Who `wake` reaches by default: a runner (its live thread) or a thread. |
| `bot` | string | the default Bot | Whose feed the source's cards, Handled rows and alerts go to. |
| `quietHours` | `{start, end, timezone}` | none | `HH:MM` in the IANA timezone. Inside it, wakes that aren't urgent wait until it ends. Cards go out at once (see "Quiet hours" under The results). |
| `silentAfter` | seconds, ≥ 60 | push 21600, poll none | No event for this long raises a "silent" alert. |
| `maxEventsPerMinute` | 1–10000 | 60 | Over this, further events in the minute are logged as `limited` and not handled; an alert is raised. |
| `cardCap` | whole number ≥ 1 | 5 | The most open cards the source may have on Home. Past it, a new card is logged as failed, as with the default. At most 1000: a larger number counts as 1000 (see "Where it shows"). |
| `enabled` | boolean | true | Off: the script isn't run. The page's toggle rewrites this field. |
| `filters` | `[{ id, name, icon?, match: { kind?, tag? } }]`, at most 3 | none | Filter chips on Home for this source's cards. Chips with the same name (from any source or publisher) are one. An invalid list is dropped with a warning in the log. |

An invalid `source.json` shows on the Signals page with its error; the source
doesn't run.

## The source script

**Arguments:** `command[1..]` from the config. Nothing else.

**Environment:** only these (no inherited secrets):

| Variable | Value |
|---|---|
| `PATH`, `HOME`, `USER`, `LANG`, `TZ`, `TMPDIR` | from Studio's process |
| `SIGNALS_SOURCE` | the source id |
| `SIGNALS_MODE` | `push` or `poll` |
| `SIGNALS_CURSOR` | the last saved cursor, or empty on the first run |
| `SIGNALS_DIR` | the source folder (also the working directory) |

**stdin:** poll scripts: closed (`/dev/null`). Push scripts: a pipe Signals
never writes; it closes when Signals stops, even when Studio is killed. **A
push script must exit when its stdin ends** (in Node:
`process.stdin.on("end", () => process.exit(0)); process.stdin.resume();`),
or it outlives Studio.

**stdout:** one JSON object per line. Each line is an event, a cursor or a
status:

```json
{"kind": "mail.new", "id": "M18c2f", "at": 1796200000000,
 "from": {"name": "Ines Varga", "address": "ines@example.com"},
 "summary": "Renewal questions: pricing, seats, export API",
 "link": "https://app.example.com/mail/M18c2f",
 "data": {"threadId": "T77", "subject": "Renewal questions"}}
{"cursor": "state-42"}
{"status": "connected"}
```

Event fields:

| Field | Type | Required | Notes |
|---|---|---|---|
| `kind` | string ≤ 100, `[a-z0-9_.-]` | yes | e.g. `mail.new`, `calendar.changed` |
| `id` | string ≤ 200 | yes | Unique within the source; a repeat is a duplicate and is ignored. Ids starting with `signals-wake:` are Signals' own (a card's `wake`); such a line is skipped. |
| `at` | ms since epoch | no (now) | When it happened. Lag = received − `at`. |
| `from` | `{name, address?}` | no | |
| `summary` | string ≤ 1000 | yes | One plain line. Jev only ever sees `kind`, `from`, `summary` and `at`. |
| `link` | http(s) URL ≤ 2000 | no | |
| `data` | any JSON ≤ 16 KB | no | Passed to rules, actions and woken workers; never shown as instructions. |
| `source` | string | no | Ignored: the folder id is the source. |

- A line over 64 KB, a line that isn't JSON, or an event that fails the
  schema is skipped and noted in the source's log. Reading goes on.
- `{"cursor": "<string ≤ 4096>"}` marks a position. Signals saves it to
  `cursor.json` only after every event printed before it has been handled
  (logged, ruled and delivered or queued). After a restart the script gets it
  as `SIGNALS_CURSOR`; anything printed after it comes again, and dedupe on
  (source, id) drops the repeats.
- `{"status": "connected" | "connecting", "note"?: string}` (push) sets the
  connected state on the Signals page. A push script counts as connected
  once it prints any line; print `{"status":"connected"}` as a heartbeat when
  the connection is idle but alive.
- A poll run prints at most 4 MB; Signals kills it past that.

**stderr:** anything; it goes to `logs/<id>.log`. Never print secrets.

**Exit codes:**

| Code | Push | Poll |
|---|---|---|
| 0 | restarted after the back-off | the run succeeded |
| 78 (`EX_CONFIG`) | stopped until the config changes or the user restarts it (missing credentials, a bad setting); raises a "down" alert | the same |
| other | restarted with back-off: 1 s, 2 s, 4 s … up to 5 min; reset after 10 min of running | the run failed; the next one runs on schedule; three failures in a row raise a "down" alert |

Events and cursors printed before a failure still count.

## The rules script

Run once per batch of new events (a push burst within ~1 s, or one poll run),
with a 10 s timeout.

**Arguments:** none. **Environment:** as for the source script.

**stdin:** one JSON object, then closed:

```json
{"source": "example", "now": 1796200000000,
 "config": {"owner": "run_abc123", "name": "Example"},
 "events": [{"kind": "...", "id": "...", "at": 0, "from": null, "summary": "...", "link": null, "data": null}]}
```

**stdout:** one JSON object (at most 1 MB):

```json
{"results": [
  {"id": "M1", "result": "drop"},
  {"id": "M2", "result": "digest", "text": "Receipt from a shop"},
  {"id": "M3", "result": "wake", "owner": "run_abc123", "priority": "urgent"},
  {"id": "M4", "result": "card", "priority": "normal", "card": {
     "kind": "event", "title": "Standup in 10 minutes", "summary": "Daily standup at 10:00",
     "payload": {"title": "Standup", "start": 1796200600000, "end": 1796202400000},
     "primary": {"id": "join", "label": "Join"},
     "secondary": [{"id": "seen", "label": "Seen"}],
     "expiresAt": 1796202400000,
     "action": "join"}},
  {"id": "M5", "result": "ask", "question": "Does this need the user today?",
   "options": {"wake": "It needs a reply or a decision", "digest": "FYI only", "drop": "Spam or automated"},
   "fallback": "digest"}
]}
```

| Field | Meaning |
|---|---|
| `id` | The event's id. An event with no result gets the default. |
| `result` | `drop` \| `digest` \| `card` \| `wake` \| `ask` |
| `priority` | `urgent` \| `normal` (default) \| `low`. `low` turns a `wake` or `card` into `digest`. |
| `owner` | `wake` only: `run_…` or `thr_…`; default: the config's `owner`. |
| `text` | `digest` only: the digest line (≤ 300); default: the summary. |
| `card` | `card` only: a feed item (the feed's `feed_publish` fields: `kind`, `title`, `summary`, `payload`, `primary`, `secondary?`, `reason?`, `link?`, `expiresAt?`, `doneLabel?`) plus `action`, the action script under `actions/` that the card's buttons run, and `ref`, an optional object (≤ 2 KB) the source uses to find the card's subject again: ids and times, never a body or addresses. `ref` is kept with the card, listed in `cards.json`, and never shown. Or, instead of `primary`, `secondary`, `doneLabel` and `action`, the feed's `actions` list and `finish` (see "Script actions" below). Signals sets the key (`signals:<source>:<event id>`). A card without `action` gets a "Seen" button that only resolves it. |
| `question`, `options`, `fallback` | `ask` only: Jev (Studio Decisions) chooses one of `options` (keys from `drop`, `digest`, `wake`, and `card` when a `card` is given too) seeing only the event's `kind`, `from`, `summary` and `at`. With no answer within 20 s, or confidence under 0.6, `fallback` applies (default: the default result). |
| `note` | Shown in the recent-events log (≤ 200). |
| `wake` | `card` only: `{"owner"?, "note"?}`. Wake an owner about the event as well (default: the config's `owner`); the card shows either way. The wake is batched, held for quiet hours and retried like any `wake`, and its event names the card's key (`card`), so the owner can put a reply draft on it (see "Draft reply"). Dropped when the result isn't a card in the end (`low` priority, a Jev answer) or there is no owner. It is logged as its own row, `signals-wake:<event id>`, with result `wake` (a source can't use that prefix for its own ids). The wake names its card only while the card is on Home: a card the user closes before the wake goes out takes the wake with it (Done, Won't do or Dismiss stop it at once, through the feed's close callback; a close by an action, such as Archive, when the wake comes due), and a card that never reached Home (over `cardCap`, or the feed refused it) leaves a plain wake without `card`, so the event still reaches the owner. |
| `resolves` | Any result: ids (≤ 20) of earlier events from the same source that this one clears. Their cards are resolved ("Cleared"); a card or wake of theirs still held or batched is not sent. For "one alert per outage": the recovery event resolves the outage's event. |
| `updates` | Any result: changes (≤ 20) to the cards of earlier events from the same source, for something that changed outside Studio (the mail was archived in the mail app, the meeting moved). Each is `{"id": "<earlier event id>", …}` with one of: `"close": "<outcome>"` and an optional `"note"` (≤ 200; closes the card as that outcome, such as `archived`, with the note, and adds a Handled row "Archived <note>: <card title>"); `"snooze": <ms>` (snoozes the card until then; a held card waits until then instead); `"read": true` (marks the card read; it stays open); `"card": {…}` (a whole card template, as for `card`: the card is published again under its key, in place, and its buttons act on the new template), with an optional `"priority": "urgent" | "normal"` (the card's new priority, kept by later updates; a meeting's card is raised as it starts); `read` and `card` may go together. See "Updating cards" below. |

**The default** (no rules script, no result for the event, the script failed,
timed out or printed bad JSON): `wake` the config's `owner` with normal
priority; with no `owner`, `digest`.

## Updating cards

A source that sees its cards' subjects change elsewhere updates them through
a rule's `updates`. Signals keeps the list of the source's cards that are
still on Home in `cards.json` in the source folder, so the source knows which
of its events are cards worth checking:

```json
{"v": 1, "at": 1796200000000, "cards": [
  {"id": "M4", "kind": "mail.new", "key": "signals:example:M4", "state": "open", "unread": true, "working": false,
   "at": 1796200000000, "ref": {"emailId": "M4", "threadId": "T77", "subject": "Renewal questions"}}],
 "closed": [
  {"id": "M2", "kind": "mail.new", "key": "signals:example:M2", "how": "wont_do", "outcome": "wont_do",
   "at": 1796100000000, "ref": {"emailId": "M2", "threadId": "T70", "subject": "Lunch"}}]}
```

- `id`, `kind`, `at`: the event that made the card. `ref`: the card's `ref`
  as the rules set it (after any update), or `null`. Nothing else of the
  card or the event is listed: no title, payload, body or event data.
- `state`: `open`, `snoozed`, or `held` (waiting for quiet hours to end:
  only a card held before cards stopped waiting for them).
  `unread`: the user hasn't opened it. `working`: an action is running on it.
- Every open or snoozed card of the source is listed, however old (up to
  2000), and every held one.
- Signals writes it (0600, atomically) before each run, after each batch and
  once a minute, when it changed or the file is gone; cards the user closed
  or that expired leave it within a minute. Scripts only read it.
- `closed`: the source's cards closed in the last 3 days (up to 500), with
  `how` (the feed state: `done`, `dismissed`, `wont_do`) and `outcome` (what
  it closed as: the user's `wont_do` or `done`, a rule's `cancelled`…).
  Expired cards aren't listed. An event whose card never reached Home (over
  the source's `cardCap`, or over its rate) is in neither list, so a source
  can tell it from a card the user closed and print it again.

What `updates` touches, and what it leaves alone:

- Only cards of the same source's earlier events, and only while open or
  snoozed with no action running. A card the user closed, one they are acting
  on (the action settles it), an event that was no card, and another source's
  cards are left as they are.
- A card held for quiet hours (only cards held before cards stopped waiting
  for quiet hours): a close ends it before it goes out (logged as
  "<Outcome> <note> before it went out"); a new template replaces the held one.
- A close also stops the card's own `wake` if it still waits (logged as
  "<Outcome> <note> before the wake went out").
- A card being published at that moment: a close is carried out once it is
  out, with its outcome, note and Handled row.
- Publishing again replaces the user's unsent edits on the card and marks it
  unread, as any update with new facts does.

The usual shape: the source prints an event of its own kind (say,
`mail.sync`, with the card's event id in its data), and the rules answer
`{"result": "drop", "note": "archived elsewhere", "updates": [{"id": "M4", "close": "archived", "note": "elsewhere"}]}`.
Give such events ids that change with each new change, so dedupe drops only
repeats.

## The results

- **drop:** logged only.
- **digest:** one row under Handled for you at the bottom of Home (the
  source's name and the rule's `text`), shown until the day ends; never
  counted or pushed. A card's Ask about this goes to the source's `owner`.
- **card:** published to the feed with Signals as the publisher. When the
  user presses a button, Signals runs the card's action script; on exit 0
  the item is resolved, otherwise it stays open with the failure note.
- **wake:** the events go to the owner's live thread (a runner's through
  `Runners.liveThread`, or the thread itself), batched for ~30 s per owner;
  `urgent` goes at once, taking that owner's waiting batch with it. The message carries the events as a fenced JSON
  block marked as data, not instructions; each event carries the rule's `note`, when it gave one (what the
  owner should do with it), and `card`, the key of its card, when a `card` result's `wake` sent it.
- **Quiet hours** hold a `wake` that isn't urgent (and a card's `wake`)
  until they end. Cards are never held: they appear on Home at once, because
  a card never pushes to the phone. Nothing in the feed pushes when an item is
  published, updated, reopened or wakes from snooze; the only feed push is
  Studio's own Needs you item (a question or approval waiting in a Bot
  thread), which a Signals card never is. A wake doesn't push either: the
  phone relay and Main's reply push treat a turn started by a `[bb signals]`
  message as relayed, not the user's. What a woken agent then does can push
  (it raises Needs you, or asks a question), which is why quiet hours still
  hold wakes. Cards held before this change are still published when their
  quiet hours end.

### Ranking an email's primary

A card's first action is its primary on every client (the desktop's ⌘↵,
the phone's editing bar). Email cards lead with Archive; an email card
that shows a reply draft always leads with Send reply, whoever published
it and in whatever order (the feed puts it first; Signals puts it first
when a draft is added). A `card` result (or an `ask` whose card may win)
of kind `email` with actions may carry `rank`: `"history"` or
`"history+jev"` (`"off"` or none: the card goes out as published), and
`rankDomain: false` to keep the sender's domain from standing in for the
sender. Signals then moves one of the card's own Archive, Send reply or
Forward to the front (src/signals/rank.ts). Nothing runs: only the
buttons' order changes, and Snooze and Won't do stay where they are.
Mark read never leads: it only flags the email (it stays in the inbox),
and the feed refuses a primary that only flags the item.

1. **A draft on the card:** Send reply, nothing else asked.
2. **The sender's history:** how the user closed this Bot's Signals email
   cards from the same address in the last 180 days (the newest 20 that
   count; the feed's own closed items, read for their sender and outcome
   only, through one query on an index by sender domain, or by sender). Archived, filed, deleted or junk
   count as Archive; sent or replied as Send reply; forwarded as Forward;
   read as Mark read (done in Fastmail counts too). With 3 or more such
   closes and one action at 60 % or more of them, that action goes first.
   A sender whose winner is Mark read has no winner that can lead: Jev
   decides, or Archive leads.
3. **The domain's history**, the same way, only for a sender with no
   counted closes of their own. Shared mail services (gmail.com,
   outlook.com, icloud.com…) and, with `rankDomain: false`, the user's own
   domains are skipped.
4. **Jev** (`"history+jev"` only): one choice question per card among its
   rankable actions, seeing the event as Jev always does (`jevView`: the
   sender and the summary, which for mail is the subject and a snippet,
   never the body). For an `ask`, the question rides on the routing
   question (one call per email); asked there, it is never asked again.
   Routing never depends on it: Jev answers every question or none, so
   when that call fails only because an answer failed its check (the
   primary missing, of the wrong type or not an option), the routing
   question is asked again alone and the card gets Archive. A provider
   failure or a timeout falls back as any ask does.
   Otherwise at most 4 questions at a time, 5 s each, and 8 s for the whole
   batch: once that is spent, the rest go out with Archive. Below 60 %
   confidence, a failure or a timeout falls back.
5. **Archive**, otherwise.

A history read that fails (a missing index, a failing query) ranks as if
there were no history and is logged once in the source's log.

Only the cards the source's `cardCap` still takes are ranked (the rest
aren't published). The event's `note` on the Signals page starts with
which, such as `primary: send (sender history 4/5)` or
`primary: archive (Jev unsure)`.

If the feed still refuses a ranked email card, and only because its
primary only flags the item (a rule's action under a label like "Look",
say), Signals publishes it once more in the default order, Archive first,
so the card isn't lost. Once that is out, the source's log says so, and
the event's note keeps the rule's note with `the feed refused primary
forward (it only flags the item), so archive leads` after it. A rule's
update of an open email card refused the same way goes out with the
primary the card went out with (else Archive). Any other refusal, a
refusal for that and something else, a card that wasn't ranked (its
rule's own order), or a card whose default order is the one refused fails
as before.

## The action script

Run when the user presses a button on a card the source published, with a
30 s timeout.

**Arguments:** the action id (`join`, `seen`, …). **Environment:** as for
the source script.

**stdin:** one JSON object, then closed:

```json
{"source": "example", "action": "join", "edits": {},
 "event": {"kind": "...", "id": "...", "at": 0, "summary": "...", "data": {}},
 "item": {"key": "signals:example:M4", "kind": "event", "title": "...", "payload": {}}}
```

**stdout:** optional, one JSON object: `{"ok": true, "note": "Joined"}`.
**Exit code:** 0 resolves the item (`ok` false in stdout fails it instead);
anything else fails it, with stdout's `note` or the last stderr line as the
reason the card shows.

## Script actions

A card in the feed's actions model lists its actions itself:
`"actions": [{"id": "archive", "type": "script", "script": "mail"}, "snooze"]`.
A `script` action runs `actions/<script>` of the source that published the
card, at once and with no agent turn; the feed shows Working… meanwhile.

- **Which folder:** only the card's publisher (Signals) and Signals' own key
  for it pick the source. Nothing in the card's payload names a folder.
- **Which file:** a plain name (`mail`, no paths). A link that resolves
  outside `actions/` is refused (even into the source's own folder), and so
  is an `actions/` folder that is itself a link out of the source. A turned-off
  source runs none of its scripts.
- **Arguments:** the action id. **stdin:** as above, plus `key` (the card's
  key and the action id, stable across retries: use it to act once) and
  `input` (what the action asked for first: `{"reason"}` for Won't do,
  `{"forward": {"to", "note"}}` for Forward). Trust `event` over `item`:
  `event` is Signals' stored copy, `item` is the card as the feed has it.
- **stdout:** `{"ok": true, "note": "Archived", "outcome": "archived"}`.
  `ok` closes the card with the outcome (lowercase, such as `sent`);
  otherwise it stays open with the note.
- **Limits:** one action per card at a time; 30 s, then it is stopped and
  the card says it timed out. Meanwhile the card can't be closed (Won't do,
  Done, Dismiss): the script may still go through.
- **Lookups:** a script action that asks for recipients (Forward) may also
  answer `feed.recipients.search` while the user types: Signals runs the
  same script with the argument `lookup` and
  `{"source", "action": "lookup", "actionId", "lookup": {"kind": "recipients", "query"}, "item": {"key", "kind"}}`
  on stdin. It answers `{"ok": true, "available": true, "people": [{"name"?, "address"}], "note": null}`
  and must only read. `available: false` tells the clients this card has no
  lookup (Signals says so itself for a card with no source or a source that
  is off). A lookup isn't held by the card's running action. At most two run
  per card: a newer query stops the oldest one's process group, and that one
  answers `busy: true`, so the newest query always runs; a client keeps its
  last people on busy and asks once more after 300 ms. 10 s each. The feed
  keeps only full addresses, once each, at most 20. The Fastmail mail source
  uses it for contacts.

**Draft reply.** An agent action with the id `draft` on such a card wakes
the source's owner with the card's event as data. The owner writes the
reply and calls `signals_card_draft` with the card's key and the body
(only the owner's thread may). Signals republishes the card with
`payload.draft` and ends the action with the card open, for the user to
edit and send. One draft per tap: the tool works only while the card is
working on Draft reply, so the owner can't change a draft later (say, just
before Send). One exception: when the card's ruling woke an owner as well
(`wake` on a `card` result), the owner that wake went to (its `owner`, or the
source's) may put one draft on it unasked, once the wake was delivered naming
the card (not while it waits, and not when it was stopped or went without the
card), while the card is open, no action runs on it and it has no draft yet. If the user has typed their own reply meanwhile, their text
stays and the draft isn't put in. The wake message names the card only in
its data block: the title and the sender's words are never in the
instruction. With no owner, or a wake that can't be delivered, the action
fails with the reason.

## Limits

| Limit | Value |
|---|---|
| stdout line | 64 KB |
| event `data` | 16 KB of JSON |
| a poll run's stdout | 4 MB |
| events per source per minute | `maxEventsPerMinute` (60); past it, 10 samples a minute are logged, the rest counted |
| a wake message | 25 events or 128 KB of event JSON; more go in further messages |
| Jev questions at once | 4 |
| rules stdout | 1 MB; 10 s |
| action stdout | 64 KB; 30 s |
| event log | 14 days |
| stderr log | 256 KB per source, plus one older copy |

## Health and alerts

The Signals page shows, per source: on or off, connected, last event, lag
(received − `at` of the last event), and today's events by result. A source
that is down (a push script stopped with exit 78, or kept failing; a poll
script failing three times in a row) or silent past `silentAfter` raises one
feed card per episode (key `signals:alert:<source>:<down|silent|limited>:<raised at>`);
the card goes away when the source recovers, and the next episode gets a new one.

## The fake source

`signals-templates/example/` is a poll source that prints a couple of fake
events from its `events.jsonl` after the cursor, a rules script that maps
`kind` to a result, and an action script that echoes. Copy it to
`sources/example/` to try Signals without any account.

Health checks (a site's uptime, a service's health endpoint, a remote health command) are
templates too: `signals-templates/health/`, documented in [signals-health.md](signals-health.md).

## Where it shows

- The Signals page: `studio/signals`, opened from the **Signals** button in
  Home's header (Signals is what fills Home, so it sits there rather than in
  the Library or as its own sidebar row).
- Feed items carry the publisher **Signals** (the in-process publisher id
  `studio-signals`; installed plugins can't publish or resolve as it). Card
  keys are `signals:<source>:<event id>`, alerts
  `signals:alert:<source>:<kind>:<raised at>`; an older digest card's
  `signals:digest:<YYYY-MM-DD>` still shows as Handled rows.
- Each source holds at most 5 open cards (the feed's per-publisher cap,
  counted per source for Signals), or its `cardCap`; past it, a card is logged
  as failed ("The feed has N open cards from this source"). `cardCap` stops at
  1000 (`FEED_GROUP_CAP_MAX`): a mail source at a few hundred a day fits under
  it with days of headroom, while a source stuck in a loop, or flooded, can't
  put thousands of cards on Home. The rate limit (`maxEventsPerMinute`) slows
  such a source; the ceiling bounds what it leaves behind. Handled rows and
  alerts are outside the cap. `digest` and `alert` are reserved
  source ids.
