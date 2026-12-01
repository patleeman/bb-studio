# Fork API (BB Studio): windows, approvals and backend hooks

The rest of the fork-only API, with the same rules as fork-api.md: every member is experimental, and a plugin that also runs on stock bb checks each one exists before using it. The names are listed in fork-api.md.

## Windows

- `app.slots.experimental_window({ id, title, component })` → a component
  bb can show in a window of its own, with no bb chrome around it.
- `experimental_useWindows()` → `{ native, register, open, toggle, close }`.
  `open(windowId, { width, height, x, y, transparent, frame, alwaysOnTop,
resizable, hotkey, params })`. `hotkey` is a
  system-wide shortcut that shows or hides the window; `register` sets it up without showing the window.
  `params` reach the component as the page's query string. In a browser
  `native` is false and `open` opens a plain popup. `hotkeyRegistered(windowId)`
  says whether the system took the window's hotkey; another app may hold it.
  Also `minWidth`, `minHeight`, `titleBar: "hiddenInset"` (traffic lights
  inside the content) and `rememberBounds` (reopen at the last place and size,
  per display). `center` opens it mid-screen; `hideOnBlur` closes it when it loses focus.
  Opening a window that is already open with other `params`
  loads the new address in the same window, which keeps its place and size.

## Launcher items

- `app.slots.experimental_launcherItem({ id, title, icon, section, keywords?,
order?, run })` → an app (`section: "apps"`) or action (`"actions"`) a
  launcher can list and run. `run` is called in the launcher's window, so it
  must work from any window.
- `experimental_useLauncherItems()` → every plugin's items, for the plugin
  that draws the launcher (Studio's, on a window with `center` and
  `hideOnBlur`).

Names: `ExperimentalLauncherItemRegistration`, `ExperimentalLauncherItem`.

## Pop out a route

- `useBbNavigate().experimental_popOut({ path, title?, width?, height? })`
  → `Promise<boolean>`: opens any bb route (a thread `/threads/<id>`, a
  plugin panel, the `path` of a dragged item) in a window of its own with
  no sidebar, rail, plugin main header or bb page header; everything else
  works as in the main window. In the desktop app it is a native window that
  remembers its size and place per path; in a browser, a popup. Popping out
  an open path focuses its window. Defaults to 960 by 720. Resolves false
  when `path` is not a bb route of this origin (it must start with `/`) or
  the popup was blocked.

## Approvals

- Backend: `await bb.experimental_hooks.experimental_requestApproval({ title,
message, detail?, items?, confirmLabel? })` → `{ approved, picked }`. bb
  shows the request in a dialog the plugin does not draw and waits up to ten
  minutes. `picked` is the ids of the `items` the person allowed.
- Only a person can answer: the desktop app shows a native dialog and signs
  the answer with a key that exists only in its main process; a browser
  must first be paired through that dialog. Agents, the CLI and plugin code
  can ask but cannot approve, so do not build your own approve button or
  token for anything an agent must not grant itself.

## Interrupted turns and host daemons

- `bb.events.on("experimental_turn.interrupted", ({ thread, reason }) => …)`:
  a turn ended without finishing. `reason` is `manual-stop`, `host-removed`,
  `host-daemon-restarted`, `host-connection-lost`, `provider-turn-idle` or
  `provider`. bb also emits `thread.idle` or `thread.failed` for that turn.
- `bb.events.on("experimental_host.connected", ({ host, restarted }) => …)`:
  a machine's host daemon connected; `restarted` is true for a new daemon
  process.
- `bb.events.on("experimental_host.disconnected", ({ host, reason }) => …)`:
  the daemon went away (`daemon-disconnect`, `expired` or `removed`).

## Files an agent changed

- `bb.events.on("experimental_thread.fileChanged", ({ thread, changes }) =>
…)`: an agent in the thread finished an edit, a write or a patch.
  `changes` is `[{ itemId, path, kind: "add" | "update" | "delete",
movePath? }]`, in order. Use it to refresh an open editor or preview
  without polling the thread's events.

## Before a thread is deleted

- Backend: `bb.experimental_hooks.experimental_beforeThreadDelete(async ({
threadId }) => { ... })`. bb awaits it for the thread and for each thread
  deleted with it, before anything is marked deleted. Throw to refuse the
  deletion; the message is shown to whoever asked. One handler per plugin.

## Keep deleted threads (Recently deleted)

- Backend, BB Studio's plugin only: `bb.experimental_hooks.experimental_recoverableThreadDelete({
plan, delete, restore })`. bb asks `delete({ threadId, source })` before a
  thread delete that is not `permanent`; answer `{ keepDays, purgeAt }` to
  keep it (bb deletes nothing), null to let bb delete it for good. Throwing
  refuses with 409 `recoverable_delete_failed`. Delete with `permanent: true`
  yourself when you purge.

## Context at the start of each turn

- Backend: `bb.experimental_hooks.experimental_turnContext(({ threadId }) =>
string | null | Promise<string | null>)`. bb calls it each time a turn
  starts in any thread (a thread starting, or a message that starts a new
  turn; not a message steered into a running turn) and gives the agent what
  it returns, under "Context from the <plugin> plugin at the start of this
  turn:", after the turn's own input. It is agent-only: the timeline does
  not show it, and it is not stored in the thread's history. Return null for
  threads you have nothing to say about. Bounded: bb waits at most 500 ms
  for all plugins together, keeps at most 8000 characters per plugin, and
  ignores a throw, a rejection or a late answer. One provider per plugin.
  bb's own `bb.agents.contributeInstructions` and `configure` instructions
  are different: they are read only when a provider session is built, so a
  live session never sees later changes.
- A plugin that rebuilds history after a provider move registers with
  `experimental_turnContext(fn, { providerMove: true })`. Only such plugins
  get `providerMove: { operationId, from, to, historyTokens, at }`; they get
  it on every turn start until a turn with real input completes on the new
  provider (a failed start or failed turn gets it again; a later context
  clear cancels it). That turn waits up to 5 s for them, they share about
  `historyTokens` × 4 characters (at most 1.2M), and their text goes before
  the user's message. If none returns text the turn fails to start (503
  `handoff_unavailable`) so the history is never silently dropped. With no
  such plugin registered, moves are refused (`no_handoff_handler`) unless
  forced.
- `bb.experimental_hooks.experimental_moveThreadProvider(threadId, {
  providerId, model?, permissionMode?, historyTokens?, dryRun?,
  includeArchived?, force? })` moves a thread in process, with the same checks and
  result as `POST /threads/:id/move-provider`. It resolves
  `{ ok: true, status, threadId, from, to, historyTokens }` or
  `{ ok: false, threadId, httpStatus, code, message, reason }` and never
  throws for a refusal. `experimental_features.providerMove` is true when
  it exists.

Names: `ExperimentalTurnContextProvider`.

## Auto: pick the model when a thread is created

- Backend: `bb.experimental_hooks.experimental_autoRouter({ resolve, label?,
enabled?, isDefault? })`. While `enabled()` is true, the model pickers list an
  Auto provider (id `auto`, one model `auto`). A thread created with it, one
  naming no provider and no model while `isDefault()` is true (workers too;
  never a fork), or a root thread in a project whose saved default is Auto,
  is created on what `resolve({ projectId, text, parentThreadId,
  originPluginId, permissionMode, signal })` returns: `{ providerId, model,
  reasoningLevel?, serviceTier? }`. The project then remembers Auto. The
  thread never runs as Auto. bb waits at most 8 seconds and then aborts
  `signal`; null, a throw, a late answer or an Auto target leaves the thread
  on bb's usual defaults. Return only enabled providers that support a
  permission mode at or below `permissionMode`. One router per bb, and only
  BB Studio's own plugin (id `studio`) may register it: the call throws for
  any other plugin. Check `experimental_features?.autoRouter` first.

Names: `ExperimentalAutoRouter`, `ExperimentalAutoRouteRequest`,
`ExperimentalAutoRouteTarget`.

## One-line model call

- Backend: `await bb.experimental_hooks.experimental_completeText({ prompt,
timeoutMs?, signal? })` answers with the AI service the user picked for
  thread titles: one call, no tools, no thread. The reply is one cleaned
  line. `{ ok: false, reason }` when the title task is off, no service is
  ready, or it fails or times out (8 s at most). Check
  `experimental_features?.textCompletion` first.

Names: `ExperimentalTextCompletionRequest`, `ExperimentalTextCompletionResult`.

## Where a fork came from

- A fork's `ThreadResponse` (in `thread.created`, `bb.sdk.threads.get` and
  `list`) has `originKind: "fork"` and `sourceThreadId`; `list` filters by
  both. Backend: `await bb.experimental_hooks.experimental_threadForkPoint(threadId)` →
  `{ sourceThreadId, sourceTurnId, sourceSequence } | null` adds where in
  the source it branched: the last source turn its copied history ends with,
  and the sequence of that turn's `turn/completed` event in the source.
  Both are null when the fork copied no history. Resolves null for a thread
  that is not a fork or whose source was deleted. It reads the events, so it
  works for forks made before it existed; call it after `thread.created`
  once the fork has started (its history is copied right after creation).

Names: `ExperimentalThreadForkPoint`.

## Quiet turns

- Backend: `bb.experimental_hooks.experimental_classifyTurns(({ threadId,
finalOutput }) => ({ quiet }))`. bb asks it for every turn that finishes;
  it must be synchronous, pure and fast. A quiet turn leaves the thread
  read, posts no completion notice to its parent and sends no notification,
  and `thread.idle` carries `experimental_quiet`.
- Frontend: `app.slots.experimental_replyClassifier({ id, classify(text) })`
  → `{ quiet }` makes the thread view draw that reply as a small "Quiet
  check" marker. Use the same rule on both sides.
- Frontend, optional: `classifyMessage(text, { part, initiator })` on the
  same registration → `{ sender?, previewStart? }` draws a message that came
  into the thread (not typed by the user) as a system row "Message from
  <sender>", its preview starting at `previewStart`. With a quiet reply the
  row and the reply fold into that one row. Return null for anything else.

## Compacting on your own

- `bb.sdk.threads.compact({ threadId, reason })` compacts a thread as bb
  does when you type `/compact`, but as the system's turn: no user message.
  The thread view draws it as one quiet row, "✓ Compacted · <reason>"
  (for example "cache warming ended"), with a spinner and "Compacting…"
  while it runs. The reason is one line of plain text, at most 200
  characters (no line breaks, control, format or bidi characters); anything
  else is refused with 400. The turn is quiet: no attention, push or parent
  notice. Leave `reason` out for a compaction the user asked for. An older
  bb ignores `reason` and draws it as the user's.

## Automated inputs

- `bb.sdk.threads.send({ …, experimental_notice: { source, label } })`
  sends an automated input the user did not type. `source` is one of
  `watcher`, `runner`, `check-in`, `reminder`, `maintenance`, `resume`,
  `schedule`, `handoff`, `keepalive`; another source is ignored (the
  message arrives as an ordinary one). `label` is one line, at most 120
  characters; a label that isn't is refused with 400. The model gets the input
  as is.
- Your own input is the system's turn and may still ask for approvals. One
  sent with `senderThreadId` stays that thread's turn (approvals denied). To
  a thread that hasn't started, the notice is dropped and the message
  starts the thread as before.
- The thread view draws it as one quiet row, "<source> <label> · <first
  line>". A quiet reply (`[PASS]`) folds into it ("… · handled", which
  expands to the input, the steps and the reply). A real reply stays a
  message under it. An urgent (⚠) or critical input, or a failed turn, is
  drawn in full. A quiet keepalive leaves no row.
- Check `bb.experimental_hooks.experimental_features?.threadNotices` first:
  an older bb ignores the notice and draws the input as the user's.

## Title rows in cards

`layout: { cards: { gap, radius, titleRow: true } }` in an app backdrop's
`useAppearance()` makes a page's title the first row of its card. bb sets
`data-fork-title-rows` on `<html>` and moves the header's title group (the
title, breadcrumbs, a thread's rename field and its menu, and your
`experimental_threadHeader` node) into the first element marked
`data-fork-title-host` under the header's parent. The nodes move; they do
not remount, and they return to the bar when the host or the flag goes.

- bb's Settings, Skills and Plugins pages carry a host and draw the row:
  44 px, sticky, the card's width, with dense blurred glass that shows once
  the page scrolls (`--fork-title-row-background`, `--fork-title-row-filter`).
- Your own page or a thread: render an empty `<div data-fork-title-host="">`
  where the title should go and style it yourself. A page with no host keeps
  its title in the bar.
- Under `cards`, bb's page, transcript and list scrollers reserve no
  scrollbar gutter and show a thin overlay thumb on hover and scroll. Mark
  your own scroller `data-fork-overlay-scroll` for the same.

## bb's first run

- `app.slots.experimental_firstRun({ id, component? })` → takes over bb's
  setup screens on a data dir whose first run is not done. bb waits for
  plugin frontends to load, then draws `component` full-window with
  `{ finish }`; `finish()` marks the first run done and shows the app. With
  no component bb finishes at once. The first registration by plugin id
  wins; without one bb shows its own screens.
- `app.slots.experimental_modelPickerGate({ id, component })` → drawn in
  place of bb's model picker with `{ hasSelectedModel, children }`;
  `children` is bb's picker. Return it to keep the picker. The first by
  plugin id wins; a throw falls back to the picker.

## Hide bb's own entries

- `app.slots.experimental_hideHostEntries({ id, navigation?, pages?,
settings?, settingsSections?, footer?, promptStack?, promptStackFor? })` → takes bb's own entries out of
  the app: sidebar navigation keys (`__bb__/skills`, `__bb__/extensions`, …
  or `<pluginId>/<panelId>`), pages (`"skills"`: its address goes home),
  settings (`"cli-skills"`, also left out of settings search), Settings
  pages (`"mobile"`: left out of the list, the palette and search; its
  address goes to General) and sidebar footer items by key
  (`builtin:mobile`, `builtin:report-bug`, `plugin:<pluginId>/<itemId>`:
  out of the footer, More and Customize) and parts of the stack above a
  thread's composer, everywhere (`promptStack`) or per thread
  (`promptStackFor: { get(threadId), subscribe }`): `"active-child-threads"`
  (running children leave the Active child threads card; a child waiting on
  the user stays) and `"thread-context"` (the parent/changed files/pull
  request row; an archived or removed workspace row stays). UI only.
- `experimental_ThreadContextSegments({ threadId, projectId, environment })`
  → bb's thread context row for one thread, wherever the plugin draws it
  (for example an `experimental_threadInfoSection`).

## The skill registry

- Backend: `bb.experimental_hooks.experimental_skillsRegistryPolicy(({
operation, caller }) => ({ allowed: true } | { allowed: false, message }))`.
  bb asks it before serving any skills.sh request (`search`, `read`,
  `install`) from the app, the CLI, the SDK or an agent. `caller` is
  `{ kind: "agent", threadId }` when the request names a calling thread,
  `{ kind: "cli" }` from the bb CLI otherwise, and `{ kind: "app" }` else; it
  is what the request says, not proof of a person. A refusal, a throw or no
  answer in 5 s refuses with a 403 carrying the message. One policy per
  plugin. Once a plugin has registered a policy, bb refuses every registry
  request while that plugin is enabled but not running.

## The workbench of your own page

A nav-panel page has the same side panel as a thread. Reach it with
`useBbNavigate().experimental_workbench("page:<pluginId>/<panelId>")`, where
`panelId` is the id you registered the nav panel with. It is null while that
page is not on screen, and for a page of another plugin.

- `list`, `open`, `close`, `focus`, `layout`, `arrange` and `isTyping` work
  as for a thread, panes included: `open(spec, { pane: 2 })`,
  `open(spec, { pane: "new" })`, `arrange({ panes: 2 })`.
- `open({ kind: "tab", tab: { id } })` opens your tab registered for that
  page (`context: { kind: "nav-panel", panelId }`). Another plugin's tab is
  declined.
- `arrange` declines `widthPercent` and `conversation`, and `popOut`
  resolves false: a page's panel has no conversation beside it and no window
  of its own.
- `experimental_workbench()` with no argument never returns a page's panel.

## Codex Computer Use per thread

To keep Codex's native Computer Use (its `cua_repl` server) out of one thread, write the flag into that thread's metadata under `provider-codex`:

```ts
await bb.sdk.threads.updatePluginMetadata({
  threadId,
  pluginId: "provider-codex",
  set: { experimental_computerUse: false },
});
```

It applies from the thread's next turn: bb rebuilds the thread's Codex session when the flag changes. Remove the key (`remove: ["experimental_computerUse"]`) to allow it again. Any API client or the thread's own agent can write the same metadata, so this is a default, not a lock. A provider reads its own thread metadata as `context.experimental_pluginMetadata` in `deriveProviderOptions`.
