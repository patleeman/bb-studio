# Studio Mobile

Part of BB Studio. The server side of the [BB Studio iOS app](../../../ios/README.md).
Plugin ID: `mobile`. It:

- relays BB's push notifications to the app over APNs (`apns:` tokens), and
  forwards every other token to Expo unchanged;
- lets other plugins notify the same phones through its `notify` RPC;
- keeps muted threads in sync across devices;
- tells the app to remove notifications for threads you have read, answered,
  archived, or deleted.

It needs BB 0.45 or newer and Plugin SDK 0.6.15 or newer. For wiring and
settings, see [`skills/mobile-push/SKILL.md`](skills/mobile-push/SKILL.md).

## Notifications

- **Reply.** Finished turns (any thread's reply, including the Bot's) carry
  the `BB_REPLY` category: a Reply field that sends the text to the thread.
  Errors are plain alerts.
  Tap one to open the thread.
- **Actions.** Approval, plan, and question notifications keep lock-screen
  actions. The relay looks up the thread's pending interaction and adds it to
  the push. Actions target only that exact request.
- **Quiet completions.** A finished turn with no text, or only `[PASS]`, is not
  sent to APNs or Expo. The relay still reports success.
- **Only turns the user started.** For BB's own push of a finished turn,
  the relay reads the turn: what started it and its final reply. It pushes
  only when the user started the turn (a message they sent) and it ended with
  a reply that says something (not `[PASS]` or only an approval card), or
  with none (a provider retry is judged by the request it retries; a Studio
  Feed action carrying words the user typed counts as theirs: Studio records
  those sends, and the relay asks it, `needsYou.feedReply`, pushing nothing
  when Studio can't answer). A turn
  Studio's keepalive, an automation, a check-in, a runner,
  Signals, Studio, the Feed or another thread started never pushes its
  reply: what must reach the user comes as Studio's `needs-you` push. When
  the turn can't be read, the push goes out.
- **No double alert, no lost reply.** A `needs-you` push with `quietsReply`
  (the agent's own mark) drops BB's push of the reply of the turn that was
  running when it came in (for 3 minutes at most). A turn that starts after
  it (the user's answer) pushes its reply (`needs-you-quiet.ts`).
- **Needs-you always goes out.** It carries its own collapse key (one per
  ask), so it is never folded into a conversation's reply window. At
  the desk it is held like the rest and sent as itself when the user leaves,
  unless its ask is over by then (the thread was read after it was held, or
  Studio says the conversation no longer needs the user, `needsYou.open`);
  it never expires.
  Its badge is counted again as it goes out (`needsYou.count`), so it says
  how many items need the user then, not when it was held.
- **One push per conversation per 3 minutes.** A plain reply push
  (`turn-finished`, no `coalesceKey`, no loop, no interaction)
  goes out at once and opens a window for its conversation (else its thread).
  Later ones wait; when the window ends, the latest goes out as one push,
  "N new · …", with the collapse id `conversation:<id>`, so it replaces the
  earlier one. A conversation read before then gets none. Approvals,
  questions, errors, loops and keyed alerts are never held.
- **At the desk.** "Hold phone notifications while I'm at my Mac" (Studio's
  settings, Phone notifications; on by default; `desk_hold_set`). Studio's
  overlay on the desktop app and on computer browsers calls `desk_beat`:
  "active" every 45 seconds while the user is there, "away" once when they
  leave. Here means a key, click or scroll in a Studio window in the last 10
  minutes, while the Mac is unlocked and its idle time (the desktop app's
  `experimental_systemActivity`) is under 2 minutes. The Mac's idle time alone
  doesn't count: a mouse or receiver that sends events by itself keeps it at
  zero. Focus and pointer drift don't count, and a browser an agent drives
  reports nothing. Older apps report their own window's input over 2 minutes.
  A beat that doesn't arrive (Studio reloading) is retried at the next check. While any client's last
  beat is "active" and under 2 minutes old, replies, asks and errors about a
  thread are held, not sent. When every client is away or silent, the held
  pushes whose thread is still unread (or whose ask is still open) go out: the
  newest one when it is one conversation, else one summary, "N updates while
  you were away", that opens the newest. Held over 10 minutes: dropped. No
  beat at all, or a stale one: pushes go out as before. Test pushes, loops and
  keyed alerts are never held. Held pushes live in memory; a reload drops them.
- **Muted threads.** A muted thread sends nothing to the app. Other
  subscribers still get it.
- **Collapse ids.** A `notify` call with `coalesceKey` sets `apns-collapse-id`,
  so pushes with the same key replace each other on the phone. Keys over 64
  bytes are hashed.
- **Payload size.** APNs rejects payloads over 4096 bytes, so the relay
  shortens a long body with an ellipsis.
- **Server identity.** Each push carries this relay's persistent server ID. The
  app checks it before opening, acting on, or clearing a notification. Update
  the relay along with the app; older notifications without an ID need manual
  review in the app.
- **Clearing.** Every minute, and shortly after a thread resumes, is archived,
  or is deleted, the relay checks the threads it notified about (for three
  days). Settled ones get a silent background push, and the app removes their
  notifications.
- **Devices.** The relay remembers each APNs device that received a push. It
  forgets a device after 30 days without one, and at once when Apple rejects its
  token for good. `notify` sends only to remembered devices, and its `sent`
  count includes only successful, unmuted deliveries.
- **Retries.** Notification tracking survives transient lookup or APNs
  failures, so the next check retries.

## Bots in notifications

`notify` takes the Bot a push is about: `botId`, `conversationId` (the
conversation it belongs to; a worker's is the conversation that started it)
and `workerId` (a worker's own thread). A conversation or worker needs its
`botId`, and a worker needs its `conversationId`. Studio passes them on every
push it sends for a Bot's thread (loops, runner reports, stopped threads,
hands-free voice).

- **Grouping.** A push with a `conversationId` is grouped by it
  (`aps.thread-id`), so a conversation and its workers stack together.
- **`needs-you`.** A conversation that needs the user: Studio's Needs you
  sends it once for a new ask (the conversation shows a mark in the sidebar
  and the phone's Conversations tab). It needs `botId` and `conversationId`,
  and `threadId` must be the conversation, which the app opens on a tap. It
  has the `BB_NEEDS_YOU` category: Handled (clears the mark,
  `needsYou.handled`) and Snooze 1 hour (`needsYou.snooze`) on the lock
  screen. `badge`, when sent, becomes `aps.badge`: Studio sends how many
  conversations need the user across all their Bots.
- **Worker approvals.** Studio sends one push per approval a Bot's worker
  waits on: kind `pending-interaction`, `threadId` and `conversationId` the
  conversation that shows its card, `workerId` the worker, `interactionId` the
  approval, and the title "Bot · Conversation". The relay looks the interaction
  up on `workerId` (the given `interactionId` when set), so the push gets
  `BB_APPROVAL`. BB's own `pending-interaction` push for a worker's approval
  (no `workerId`) is dropped only on a device Studio's push for that
  interaction reached. The relay waits up to 5 seconds for Studio's push and
  sends BB's when none came, or it reached no phone. Plans, questions, threads
  Studio's `bot_push_ids` calls no worker, and a Studio that can't be reached
  keep BB's push. The conversation's notification clears only once it is read
  and the worker's approval no longer waits; a deleted worker waits on
  nothing. A Bot's reply that is only an `::approval{…}` card sends no push,
  since Studio's push already covers it. A phone mute on the worker or the
  conversation mutes it.
- **Older apps.** The app before this change reads only `threadId` and
  `serverId` and ignores `kind`, so a `needs-you` push shows as a plain alert
  (an app without the `BB_NEEDS_YOU` category shows no actions) and a tap
  opens the conversation as a thread. The new keys are extra data it
  ignores. Nothing needs updating on the phone first.

## Live Activities

The phone registers APNs Live Activity tokens per device (`deviceId`, 8 to 64
letters, digits and dashes, such as `identifierForVendor`) and per Bot:

- `live_activity_register({ deviceId, botId, kind, token })` → `{ ok }`.
  `kind` is `push-to-start` (the app's push-to-start token, registered for
  each Bot it wants an activity for) or `update` (the running activity's
  token). A new token replaces the old one for that device, Bot and kind.
  Register again at every launch: tokens unregistered for 30 days are dropped.
- `live_activity_unregister({ deviceId, botId?, kind? })` → `{ removed }`:
  one Bot's kind, one Bot, or every token of the device.
- `live_activity_push` → `{ sent, removed }` sends `liveactivity` pushes:
  `{ event: "start", botId, attributesType, attributes, contentState, alert?,
  staleDate? }` to the Bot's push-to-start tokens, `{ event: "update", botId,
  contentState, alert?, staleDate? }` and `{ event: "end", botId,
  contentState, dismissalDate? }` to its update tokens. Dates are Unix seconds.
  A silent update goes at priority 5, the rest at 10. A payload over 4 KB is
  refused. A token Apple rejects for good is forgotten (`removed`), and an
  ended activity's update tokens too. With no token for the Bot it sends
  nothing and needs no APNs key.

Tokens live in the plugin's SQLite database (`live_activity_tokens`, created
by the plugin's migrations), at most 64 per device and 512 in all, the oldest
dropped first. `bbs mobile live-activities [--json]` lists them (device, Bot,
kind, last registered; not the tokens). Nothing in Studio calls
`live_activity_push` yet: it waits for the app's Bot Live Activity.

## CLI, RPC, and settings

- `bbs mobile status [--json]` shows whether APNs is ready, the relay path, and
  the last delivery.
- `bbs mobile live-activities [--json]` lists the registered Live Activity
  tokens.
- `bbs mobile deliveries [--hours N] [--json]` shows what the relay did with
  each push over the last N hours (24 by default): per hour, how many were
  sent, quiet, muted, held at the desk, folded into a window or failed, and
  the sent ones by kind; then the last 20. The journal keeps the last 1,000
  pushes in the plugin's storage: time, kind, thread, conversation and
  worker ids, category and outcome. No titles, bodies or device tokens.
- RPC: `notify`, `mute_list`, `mute_set`, `push_status`, `push_test`,
  `live_activity_register`, `live_activity_unregister`, `live_activity_push`.
- Settings (`bbs plugin config mobile`): `apnsKey` (secret) and `apnsKeyId`.
  The team ID, bundle ID, APNs environment and Expo push URL are constants,
  each overridable with an environment variable on the BB host
  (`BB_MOBILE_APNS_TEAM_ID`, `BB_MOBILE_BUNDLE_ID`,
  `BB_MOBILE_APNS_ENVIRONMENT`, `BB_MOBILE_EXPO_PUSH_URL`). The old key file
  path folded into the key: a readable file's contents moved into `apnsKey`
  once. The skill file describes each one.
- Push status and **Send a test push** are in Studio's settings, under Phone
  notifications. The plugin has no frontend, so Studio draws that section and
  asks this plugin through `push_status` and `push_test`. (Stable BB draws
  plugin sections on its own Mobile page only for the machine-access plugin.)
- No agent tools.

## Install and build

```sh
cd packages/bb-studio-mobile
npm install
npm test
bbs plugin build .
bbs plugin install .
```

## Staged preview

![Studio Mobile settings in the running BB app](assets/staged-preview.png)

The plugin's settings page in a staged BB (`node scripts/staged-bb.mjs start`)
shows its two settings: the APNs key (secret) and its Key ID. The staged BB
was upgraded from the previous version with a key ID and an unreadable test
key file path set: the key ID carried over and the key reads `[not set]`. No
private APNs key or device token is staged for the capture.
