// Ask's RPC (src/ask/service.ts): chats started on the New page with a
// profile (src/ask/profiles.ts), Instant chats in a hidden, read-only thread,
// Hand off to thread, and Settings › Profiles. The New page, an Instant chat's
// header, Home's item pane and /btw's tab call it; a phone can later build on
// the same methods. Every chat change publishes ASK_CHANGED_CHANNEL, every
// profile change PROFILES_CHANGED_CHANNEL, so open views reload.
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// The desktop imports this contract, and a plugin frontend bundle can't
// resolve the root SDK. The SDK helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

/** Studio publishes `{ id }` here when a chat starts, answers, is handed off or is added to a thread. */
export const ASK_CHANGED_CHANNEL = "studio-ask";
/** Studio publishes `{}` here after Settings › Profiles change. */
export const PROFILES_CHANGED_CHANNEL = "studio-profiles";

const id = z.string().min(1).max(200);
const tier = z.enum(["fast", "strong"]);
const origin = z.enum(["new", "btw", "home", "item"]);

/** One ask in the history list and at the top of its view. */
export const askView = z.object({
  /** The ask's thread. */
  id: z.string(),
  title: z.string(),
  question: z.string(),
  /** One line of the latest answer ("510 g"); empty until it answers. */
  summary: z.string(),
  /** What it read about the user, from its answer's "Used:" line; null when it read nothing. */
  used: z.string().nullable(),
  tier,
  providerId: z.string(),
  model: z.string(),
  /** The model's display name ("Sonnet 5.5"), for the source line. */
  modelLabel: z.string(),
  /** Tools it called, as short labels ("web", "Memex"). */
  tools: z.array(z.string()),
  /** The thread it was asked beside (/btw), and that thread's title. */
  contextThreadId: z.string().nullable(),
  contextTitle: z.string().nullable(),
  origin,
  turns: z.number().int(),
  /** Handed off: a thread of its hand-off profile now (keptThreadId: its own thread, or a new one), and it opens as one. */
  kept: z.boolean(),
  keptThreadId: z.string().nullable(),
  /** Its profile, and the one it was handed off to. */
  profileId: z.string(),
  handedOffTo: z.string().nullable(),
  /** Its agent waits on the user: an approval or a question (in the New page's list; answered in the chat). */
  waiting: z.enum(["approval", "question"]).nullable().optional(),
  addedTo: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type AskView = z.infer<typeof askView>;

export const askExchange = z.object({
  question: z.string(),
  /** The answer so far (Markdown, with any "Used:" line and ```ask blocks). */
  answer: z.string(),
  tools: z.array(z.string()),
  /** The tool running now ("web"), while the answer waits on it. */
  running: z.string().nullable(),
  done: z.boolean(),
  failed: z.string().nullable(),
});
export type AskExchangeView = z.infer<typeof askExchange>;

const detail = z.object({
  ask: askView.nullable(),
  exchanges: z.array(askExchange),
  /** The ask's thread is answering. */
  working: z.boolean(),
});
export type AskDetail = z.infer<typeof detail>;

const profileModel = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("auto"), fast: z.string().max(200), strong: z.string().max(200) }),
  z.object({ kind: z.literal("bot") }),
  z.object({ kind: z.literal("fixed"), providerId: z.string().min(1).max(100), model: z.string().min(1).max(200), reasoningLevel: z.string().max(40).nullable() }),
]);
const profile = z.object({
  id: z.string().min(1).max(40),
  name: z.string().max(40),
  icon: z.string().max(8),
  description: z.string().max(160),
  model: profileModel,
  webSearch: z.boolean(),
  changes: z.enum(["off", "default", "accept-edits", "auto", "full"]),
  bot: z.string().max(100),
  workspace: z.enum(["none", "bot"]),
  inSidebar: z.boolean(),
  handOffTo: z.string().max(40).nullable(),
});
const profileSettings = z.object({ profiles: z.array(profile).max(12), newDefault: z.string() });

/** The divider a handed-off thread shows above the hand-off turn's message (or a new thread's first one). */
const handoffMark = z.object({
  seq: z.number().int(),
  profile: z.object({ name: z.string(), icon: z.string() }).nullable(),
  /** The Bot it is a conversation of now. */
  bot: z.string().nullable(),
  /** The chat itself became the thread (its earlier questions and answers show open); false: a new thread (they show folded). */
  inPlace: z.boolean(),
  earlier: z.array(z.object({ question: z.string(), answer: z.string() })),
});
export type HandoffMark = z.infer<typeof handoffMark>;

export const askRpcContract = defineRpcContract({
  /**
   * Starts a chat with a profile (the default for New when none; Instant for
   * /btw and Home). A read-only profile's chat is an Instant chat on the model
   * of the tier the question needs (src/ask/route.ts); `ask` is its record.
   * Another profile's starts a normal thread; `ask` is null. `contextThreadId`
   * is the thread it's asked beside (/btw): the chat reads it.
   */
  "ask.start": {
    input: z.object({
      text: z.string().trim().min(1).max(20_000),
      profileId: z.string().min(1).max(40).optional(),
      contextThreadId: id.optional(),
      /** What it's asked about when that isn't a thread (a Home item): the chat's agent reads it, the user doesn't see it. */
      about: z.string().max(8_000).optional(),
      origin: origin.optional(),
    }),
    output: z.object({ ask: askView.nullable(), threadId: z.string() }),
  },
  /** Every Instant chat, newest first; `query` matches every word in titles, questions, answers and Used lines. */
  "ask.list": {
    input: z.object({ query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional(), before: z.number().optional() }),
    output: z.object({ asks: z.array(askView) }),
  },
  /** One chat: its record and exchanges, read once (BB's own chat streams the answer; read again on ASK_CHANGED_CHANNEL). */
  "ask.get": { input: z.object({ id }), output: detail },
  /** Hand off to thread: the chat becomes a thread of its hand-off profile (Work), in place when it can (`inPlace`). */
  "ask.handOff": { input: z.object({ id }), output: z.object({ threadId: z.string(), inPlace: z.boolean() }) },
  /** Add to thread: the latest answer goes into `threadId` as a message from the chat (not the user's), which that thread's agent doesn't answer. */
  "ask.addToThread": { input: z.object({ id, threadId: id }), output: z.object({ ok: z.literal(true) }) },
  /**
   * What a thread is to Ask: an Instant chat's (its ```ask blocks draw as cards only there, its header offers Hand
   * off), `instant` while it still is one, `id` the chat, and `handoff` its divider once handed off.
   */
  "ask.isAsk": { input: z.object({ threadId: id }), output: z.object({ ask: z.boolean(), instant: z.boolean().optional(), id: z.string().nullable().optional(), handoff: handoffMark.nullable().optional() }) },
  /** Whether ⌘J (Ctrl+J) opens New here (the New row shows its hint only then). */
  "ask.shortcut": { input: z.object({}), output: z.object({ modJ: z.boolean() }) },
  /** Settings › Profiles. */
  /** `notice`: the saved profiles didn't check, so these are the defaults (the saved ones are kept as a copy). */
  "profiles.get": { input: z.object({}), output: profileSettings.extend({ notice: z.string().nullable().optional() }) },
  /** Saves every profile at once, checked first (src/ask/profiles.ts checkProfiles). */
  "profiles.set": { input: profileSettings, output: profileSettings },
  /** What a profile can pick: the installed models (Codex's are the ones a read-only profile can use) and the Bots. */
  "profiles.catalog": {
    input: z.object({}),
    output: z.object({
      models: z.array(z.object({ providerId: z.string(), model: z.string(), label: z.string() })),
      bots: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  },
});
