// Ask v1's RPC: quick questions in a hidden, light thread (src/ask/service.ts).
// The desktop's sidebar field, Home's item pane and the workbench tab call
// it; a phone can later build on the same methods. Every change publishes
// ASK_CHANGED_CHANNEL so open views reload.
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { approvalView } from "../worker-approvals";

// The desktop imports this contract, and a plugin frontend bundle can't
// resolve the root SDK. The SDK helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

/** Studio publishes `{ id }` here when an ask starts, answers, is kept or is added to a thread. */
export const ASK_CHANGED_CHANNEL = "studio-ask";

const id = z.string().min(1).max(200);
const tier = z.enum(["fast", "strong"]);
const pick = z.object({ providerId: z.string().min(1).max(200), model: z.string().min(1).max(200) });
const origin = z.enum(["field", "btw", "home", "item"]);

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
  /** Kept as a thread: it is a normal thread now and opens as one. */
  kept: z.boolean(),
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

const askModelOption = z.object({ providerId: z.string(), model: z.string(), label: z.string(), tier: tier.nullable() });
export type AskModelOption = z.infer<typeof askModelOption>;

const detail = z.object({
  ask: askView.nullable(),
  exchanges: z.array(askExchange),
  /** The ask's thread is answering. */
  working: z.boolean(),
  /** What it waits on the user for while answering: approvals (Approve / Deny in the view) and whether a question waits. */
  waiting: z.object({ approvals: z.array(approvalView), question: z.boolean() }),
  /** Pass back as `afterSeq` to wait for the next change. */
  seq: z.number(),
});
export type AskDetail = z.infer<typeof detail>;

export const askRpcContract = defineRpcContract({
  /**
   * Asks a question. The model comes from `pick`, else the `tier`'s model,
   * else the tier the question needs (src/ask/route.ts). `contextThreadId`
   * is the thread it's asked beside: the ask reads it. `asThread` starts a
   * normal conversation of the current Bot instead (⌘↵ in the field);
   * then `ask` is null and `threadId` is that conversation.
   */
  "ask.start": {
    input: z.object({
      text: z.string().trim().min(1).max(20_000),
      tier: tier.optional(),
      pick: pick.optional(),
      contextThreadId: id.optional(),
      /** What it's asked about when that isn't a thread (a Home item): the ask's agent reads it, the user doesn't see it. */
      about: z.string().max(8_000).optional(),
      origin: origin.optional(),
      asThread: z.boolean().optional(),
    }),
    output: z.object({ ask: askView.nullable(), threadId: z.string() }),
  },
  /** A follow-up in the same ask; `tier` or `pick` change the model from this turn on (the same provider only; another starts a new ask). */
  "ask.send": {
    input: z.object({ id, text: z.string().trim().min(1).max(20_000), tier: tier.optional(), pick: pick.optional() }),
    output: z.object({ ask: askView }),
  },
  /** Every ask, newest first; `query` matches every word in titles, questions, answers and Used lines. */
  "ask.list": {
    input: z.object({ query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional(), before: z.number().optional() }),
    output: z.object({ asks: z.array(askView) }),
  },
  /**
   * One ask with its exchanges. With `afterSeq`, waits up to `waitMs` (at
   * most 15 s) for anything newer, so a view streams the answer by calling
   * it again with the returned `seq`.
   */
  "ask.get": {
    input: z.object({ id, afterSeq: z.number().optional(), waitMs: z.number().int().min(0).max(15_000).optional() }),
    output: detail,
  },
  /** Keep as thread: the ask becomes a normal conversation of the current Bot, listed in the sidebar. */
  "ask.keep": { input: z.object({ id }), output: z.object({ threadId: z.string() }) },
  /** Add to thread: the latest answer goes into `threadId` as a message from the ask (not the user's), which that thread's agent doesn't answer. */
  "ask.addToThread": { input: z.object({ id, threadId: id }), output: z.object({ ok: z.literal(true) }) },
  /** Whether a thread is an ask's, kept or not (its ```ask blocks draw as cards only there). */
  "ask.isAsk": { input: z.object({ threadId: id }), output: z.object({ ask: z.boolean() }) },
  /** Whether ⌘J (Ctrl+J) focuses the Ask field here (the field shows its hint only then). */
  "ask.shortcut": { input: z.object({}), output: z.object({ modJ: z.boolean() }) },
  /** Stops an ask's answer. */
  "ask.stop": { input: z.object({ id }), output: z.object({ ok: z.literal(true) }) },
  /** The models Ask uses now (each tier's, from Settings › Ask or the defaults) and the ones the Quick picker offers. */
  "ask.models": {
    input: z.object({}),
    output: z.object({ fast: askModelOption.nullable(), strong: askModelOption.nullable(), options: z.array(askModelOption) }),
  },
});
