# Needs you: asking the user from the background

The Feed is for information. Approvals, decisions and questions stay in a
conversation. When the user isn't watching, the conversation is marked as
needing them (the sidebar row, the phone's Conversations tab, the app badge)
and their phone gets one push. Tapping the push opens the conversation.

This guide is for plugins. Agents use their own chat, and `bot_needs_you`
when the user isn't watching (the Studio skill, "Needs you").

## `needsYou.ask`

A plugin that needs the user's answer while no one is in a chat with it (a
background job, a sync, a write that needs approval) calls Studio's
`needsYou.ask`:

```ts
import { z } from "zod";

await bb.sdk.plugins.callRpc({
  pluginId: "studio",
  method: "needsYou.ask",
  outputSchema: z.object({ askId: z.string(), threadId: z.string(), created: z.boolean() }),
  input: {
    key: "save:https://example.com/post",   // your id for this ask
    threadId,                                 // optional: the thread the work runs in
    title: "Save a link",
    question: "Save this link to your reading list?",
    detail: "Found while researching the launch plan.",
    options: [
      { id: "approve", label: "Save" },
      { id: "deny", label: "Don't save", description: "Nothing is written." },
    ],
    allowText: false,                         // true: the user may type their own answer
    timeoutMs: 24 * 60 * 60_000,              // default a day, at most 7 days
    callback: "approval.answer",              // your RPC method that gets the answer
  },
});
```

What happens:

1. Studio asks in a conversation. That is the conversation `threadId` belongs
   to (a worker or a run asks in the conversation that owns it), or the Bot's
   Main when there is no `threadId` or Studio doesn't know it.
2. The question shows as a form in that conversation's composer, on the
   desktop and on the phone. The form shows the title, the question, the
   detail, one button per option, and a text field when `allowText` is set.
   It is BB's plugin pending interaction (`bb.ui.requestInput`, renderer
   `approval-ask`). It uses the core ask-user-question shape, so the phone
   draws it the same way.
3. The conversation is marked as needing the user, and one push goes out.
   The push says what the title says.
4. When the user answers or dismisses the form, or it times out, Studio calls
   your `callback` method once with the answer. The mark clears.

Asking again with the same `key` while the ask is open changes nothing
(`created: false`). Once the ask is closed (answered, dismissed, timed out,
withdrawn), the same key asks a new question, with a new form and a new
push. Use a new key, or check `needsYou.ask.status` first, if you poll and
don't want to ask twice.

Asks are kept in Studio's database. An ask stays open until the user answers
or dismisses it, it times out, or you withdraw it:

- After BB or Studio restarts, an open ask is asked again in the same
  conversation.
- When its thread stops under it (a stop, the host's connection lost), it is
  asked again when the thread is idle, or after a short wait. Your callback
  hears nothing.
- If its conversation is deleted or archived meanwhile, it ends as
  `thread-gone`.

Either way it is the same ask: the push it already sent isn't sent again.

Only plugins may call `needsYou.ask` (the caller is checked). An ask that
can't be placed (the user has no Bot yet) is refused with code `invalid`.

### The answer

Your `callback` method gets one input, `approvalAskAnswer`:

```ts
// The user picked an option, or typed an answer (allowText).
{ outcome: "answered", key, askId, threadId, optionId: "approve" | null, label: "Save" | null, text: string | null }

// The ask ended without an answer.
{ outcome: "cancelled", key, askId, threadId, reason: "user" | "timeout" | "withdrawn" | "thread-gone" }
```

- `user`: the user dismissed the form. Only their own Dismiss counts; a
  stopped thread asks again instead.
- `timeout`: `timeoutMs` passed.
- `withdrawn`: you called `needsYou.ask.cancel`.
- `thread-gone`: the conversation was deleted or archived.

Register the callback like any plugin RPC. If the call fails, Studio logs it
and keeps the answer. Read it with `needsYou.ask.status`.

### `needsYou.ask.status` and `needsYou.ask.cancel`

- `needsYou.ask.status({ key })` → `{ status: "open" | "answered" | "cancelled" | null, answer }`.
  Use it to read an answer the callback missed. Closed asks are kept for 30
  days.
- `needsYou.ask.cancel({ key })` → `{ ok }`. It withdraws an open ask: the
  form closes, and the callback hears `withdrawn`.

## Feed decisions are deprecated

The Feed no longer takes approvals or decisions.

- An agent's `feed_publish` with kind `decision` is refused: "approvals and
  decisions stay in your conversation; ask there, and raise bot_needs_you if
  the user isn't watching".
- A plugin's `feed.publish` with kind `decision` still works for now, as a
  grace path. Studio logs a deprecation warning, returns it in `warnings`,
  and asks the decision with `needsYou.ask` instead. It asks in the
  conversation the item's link points to, else the Bot's Main. The item never
  enters the Feed. `feed.publish` returns an item with `closedAs:
  "asked_in_conversation"` and a link to the conversation.
- The answer comes back through your existing feed callback, as the
  decision's primary action would have: `{ itemId, key, actionId, edits: {
  choice, note? } }`. `choice` is the option id, or `"other"` for a typed
  answer, with the text in `note`.
- It keeps the Feed's rules for a key:
  - The key is yours on one Bot, as a Feed item's was.
  - Republishing while the question is open changes nothing (`updated`).
  - Once it is answered, dismissed or resolved, a republish asks nothing and
    returns `status: "closed"`, as a closed Feed item did.
  - After it expires (its `expiresAt`; without one, after 7 days), a
    republish asks again, as an expired Feed item opened again.
  - `feed.resolve` with `ok: true` on an open one withdraws it: the form and
    the mark go, and your callback isn't called.
  - The user's own Dismiss is reported as a close (`actionId: "closed"`,
    `how: "dismissed"`) only when the item set `notifyOnClose`. Its expiry,
    a resolve and a stopped thread report nothing.
  - A publisher the user turned off can't ask.

## Migration note for Memex and Real Browser

Memex (its Linkwarden and Zotero writes from a background thread) and Real
Browser (driving the user's browser outside a thread they are driving) ask the
user before acting. If either asks through a Feed decision or a Feed card:

1. Replace `feed.publish({ kind: "decision", … })` with
   `bb.sdk.plugins.callRpc({ pluginId: "studio", method: "needsYou.ask", input: { key, threadId, title, question, detail, options, callback } })`.
   - Pass the thread the work runs in as `threadId`, so the question shows in
     the conversation the user knows.
   - Use the same stable `key` you used for the Feed item, so a retry doesn't
     ask twice.
2. Register `callback` as an RPC method that takes `approvalAskAnswer`. Act on
   `outcome: "answered"` with the `optionId` you offered. Treat `cancelled`
   as "no".
3. If the plugin waited on the Feed callback's `edits.choice`, map it to
   `optionId`.
4. Remove the plugin's feed publisher setup for approvals. Keep Feed items
   only for information (a digest, a finished sync).

Until a plugin moves, its Feed decisions are asked in the conversation, and
the answer comes back through its old feed callback. Its log shows the
deprecation warning on every publish.

If a plugin asks through BB's own approval prompt inside a running turn, it
needs no change. That prompt is a pending interaction in the thread, and
Needs you already marks the conversation and pushes for it.
