---
name: smart-decisions
description: Set up or troubleshoot Studio Decisions, the one place BB Studio configures its fast Jev (System One) model and fallback model. Use it to check the Jev providers Smart Queue and other plugins use, explain why a message sent to a busy BB thread steered the running turn or waited as a follow-up, or dry-run that decision with the bb studio decisions CLI.
---

# Studio Decisions

Studio’s built-in Decisions holds the Jev provider keys, timeout, and fallback model for
BB Studio. Two things use them:

- **Smart Queue**, built in, classifies owner messages sent to a busy thread.
  It uses Jev first, then the fallback model, then follow-up. It never acts on
  messages sent by agents or other threads, so `bb thread tell` from inside a
  thread is not classified. It pauses while the standalone `smart-queue`
  plugin is enabled, so only one of them decides.
- **Other plugins** call Studio Decisions' plugin RPC (`decisions.systemOne.ask`,
  `decisions.model.ask`) with the same keys and fallback model.

## Commands

```sh
bb studio decisions status [--json]
bb studio decisions recent [--limit <n>] [--json]
bb studio decisions classify <thread-id> <message> [--json]
bb studio decisions check [--json]
bb studio decisions providers [--json]
bb studio decisions fallback [thread | off | <provider-id> <model> [<reasoning-level>]] [--json]
```

- `status` shows whether Smart Queue is on or paused, the Jev providers it will try in
  order, configuration problems, and the fallback model.
- `providers` lists every Jev provider, whether it is configured, where its key
  comes from, and its endpoint and model. It never prints a key.
- `recent` lists up to 30 decisions with the action, the classifier that
  decided and through which provider (`Jev 86% via TypeSafe`,
  `fallback model via pi/…`, or `no classifier answered`), the
  thread, and a message preview.
- `classify` runs the classifier against a thread's current context and prints
  the decision. It does not send or queue anything. With no Jev provider, it
  starts and deletes one hidden fallback-model thread.
- `check` sends a fixed sample message to Jev and reports which provider
  answered and how long it took. It never reads a thread.
- `fallback` shows or sets the model used when no Jev provider answers:
  `thread` (the busy thread's provider and default model), `off`, or a provider
  ID and model from `bb provider models`, with an optional reasoning level.

## Settings

Change settings with `bb studio settings set decisions_<key> <value>` (`bb studio settings list` shows them). The exception is `decisions_customJevApiKeyCommand`: it runs a command on the user's Mac, so only the user can set it, in the BB Studio app (Settings ▸ Studio). Agents and the CLI can't set it; ask the user instead. The provider keys are under **API keys** on Studio's settings page, or in their environment variables.

- `jevProvider`: `auto` (default), `opencode-go`, `typesafe`, `vercel`,
  `openrouter`, or `custom`. `auto` tries each configured provider in that
  order and moves on when one fails. OpenCode Go bills the owner's Go plan, not
  their OpenCode balance; the retired `opencode-zen` choice now means
  `opencode-go`.
- Provider keys are secrets: `zenApiKey` (the OpenCode key, used by OpenCode
  Go), `typesafeApiKey`, `vercelApiKey`, `openRouterApiKey`, and `customJevApiKey`. Have the owner enter them in Studio settings; never request or print their contents. Environment fallbacks are `TYPESAFE_API_KEY`,
  `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`, and `OPENCODE_API_KEY`.
- The TypeSafe model is `jev-latest`, a constant; the host can set `STUDIO_TYPESAFE_MODEL`.
- A custom provider needs `customJevEndpoint` (full HTTPS URL of a System One
  endpoint, or HTTP on localhost) and `customJevModel`. For short-lived tokens,
  set `customJevApiKeyCommand` to a command that prints the token instead of
  `customJevApiKey`. `customJevHeaders` adds `name: value` headers separated by
  semicolons.
- The Jev timeout (5000 ms) and Smart Queue's steer threshold (0.5) are
  constants; the host can set `STUDIO_JEV_TIMEOUT_MS` or
  `STUDIO_JEV_STEER_CONFIDENCE`. `batchConfidence` and `enabled` apply to Smart
  Queue only; other plugins apply their own thresholds.
- The fallback model is not a `bb studio settings` setting. Use
  `bb studio decisions fallback`, or the picker on the settings page.

Run `bb studio decisions status` after a change. It lists the Jev routes in order
and any configuration problems.

## Troubleshooting

- `no classifier answered`: no Jev provider answered, and the fallback model
  failed too. Read `bb plugin logs studio` for the reason.
- A queued card that says *Smart Queue: follow-up after the current turn* is
  released when the thread goes idle. The owner can use the card's **Send now**
  or **Steer** button to override it. Sending a card by hand cancels its
  pending decision, and editing a held card classifies the new text.
- *Smart Queue is grouping related follow-ups into one turn* shows for a few
  seconds after a thread goes idle with several follow-ups. The logs say how
  many were grouped (`Smart Queue grouped 1 of 2 follow-ups with …`). Raise
  `batchConfidence` to group less, or set it to 1 to turn grouping off.
- `request failed (HTTP 400)` from a Jev provider ends with the provider's own
  reason, such as an unsupported model name. Run `bb studio decisions check` to
  retry with a fixed sample.
- *No Jev provider is configured*: add a key here.
- To stop Smart Queue, run
  `bb studio settings set decisions_enabled false`.

Settings live under Studio with a `decisions_` prefix. Use Studio settings to enter API keys securely; never ask for or print their contents. Use `bb studio decisions` for the current CLI, such as `bb studio decisions status`.
