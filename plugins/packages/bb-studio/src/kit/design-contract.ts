// Studio's design RPC methods (designs are built into Studio). They are the
// old Studio Design plugin's (`design`) client methods with a `designs.`
// prefix, shared by Studio's app and the iOS app's generated contract.
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// Studio's frontend imports this file, and a plugin's frontend bundle can't
// resolve the root SDK. The SDK's helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

/** A screen id: a round number and an option letter, like "1a". */
export const DESIGN_SCREEN_ID = /^([1-9][0-9]{0,2})([a-z])$/;

/** Furthest down (or across) a long screen a pin or a mark reaches, in percent of the frame; see src/design/pins.ts. */
export const MAX_PAGE_PERCENT = 10_000;

/** A mark drawn on a screen (src/design/sketch.ts): points on the page as percent of the frame. */
export const markSchema = z.object({
  kind: z.enum(["pen", "arrow", "rect", "text"]),
  points: z.array(z.object({ x: z.number().min(0).max(MAX_PAGE_PERCENT), y: z.number().min(0).max(MAX_PAGE_PERCENT) })).min(1).max(400),
  text: z.string().max(200).optional(),
  said: z.string().max(400).optional(),
});

const replySchema = z.object({ id: z.string(), author: z.enum(["user", "agent"]), body: z.string(), createdAt: z.number() });

/** Where a comment's pin sits; see src/design/pins.ts. */
const pinFields = {
  pin: z.number(),
  x: z.number().nullable(),
  y: z.number().nullable(),
  elementX: z.number().nullable(),
  elementY: z.number().nullable(),
  elementRole: z.string(),
  elementName: z.string(),
  elementTag: z.string(),
  marks: z.array(markSchema).optional(),
  replies: z.array(replySchema).optional(),
};

export const designViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  projectId: z.string().nullable(),
  threadId: z.string().nullable(),
  updatedAt: z.number(),
  /** The number the next comment pin gets. */
  nextPin: z.number().optional(),
  rounds: z.array(z.object({
    round: z.number(),
    title: z.string(),
    intro: z.string(),
    screens: z.array(z.object({
      id: z.string(),
      round: z.number(),
      option: z.string(),
      title: z.string(),
      caption: z.string(),
      /** A preset name ("desktop", "slide") or "WIDTHxHEIGHT". */
      viewport: z.string(),
      updatedAt: z.number(),
      steps: z.array(z.object({ id: z.string(), label: z.string() })),
      url: z.string(),
      version: z.number().optional(),
    })),
  })),
  comments: z.array(z.object({
    id: z.string(),
    screenId: z.string(),
    step: z.string(),
    selector: z.string(),
    elementText: z.string(),
    body: z.string(),
    createdAt: z.number(),
    sent: z.boolean(),
    ...pinFields,
  })),
  resolvedComments: z.array(z.object({
    id: z.string(),
    screenId: z.string(),
    step: z.string(),
    selector: z.string(),
    elementText: z.string(),
    body: z.string(),
    createdAt: z.number(),
    sent: z.boolean(),
    ...pinFields,
    resolvedAt: z.number(),
  })).optional(),
  review: z.object({
    state: z.enum(["reviewing", "done", "needs_work", "failed"]),
    round: z.number().nullable(),
    screens: z.array(z.string()),
    at: z.number(),
    summary: z.string().nullable(),
  }).nullable(),
});

/** Longest text one on-canvas edit replaces. */
export const MAX_EDIT_TEXT = 5000;

/** What the app and native clients call. */
export const rpcContract = defineRpcContract({
  "designs.getDesign": {
    input: z.object({ id: z.string() }),
    output: z.object({ design: designViewSchema.nullable() }),
  },
  "designs.renameDesign": {
    input: z.object({ id: z.string(), name: z.string().max(200) }),
    output: z.object({ ok: z.boolean(), updatedAt: z.number() }),
  },
  "designs.deleteDesign": {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  /** Pins a comment to a spot on a screen and the element under it; `send` also posts it to the design's conversation. */
  "designs.addComment": {
    input: z.object({
      designId: z.string(),
      screenId: z.string().regex(DESIGN_SCREEN_ID),
      step: z.string().regex(/^[A-Za-z0-9_-]{0,40}$/).default(""),
      selector: z.string().min(1).max(2000),
      elementHtml: z.string().max(5000),
      elementText: z.string().max(400),
      /** The note; may be empty only for a sketch. */
      body: z.string().trim().max(4000),
      send: z.boolean(),
      /** Where it was dropped: on the page as percent of the frame (past 100 further down a long screen) and the point inside the element (0–1). Absent from older clients. */
      anchor: z.object({
        x: z.number().min(0).max(MAX_PAGE_PERCENT),
        y: z.number().min(0).max(MAX_PAGE_PERCENT),
        elementX: z.number().min(0).max(1),
        elementY: z.number().min(0).max(1),
      }).optional(),
      elementRole: z.string().max(40).optional(),
      elementName: z.string().max(200).optional(),
      /** A sketch: marks drawn on the screen, each with its words. */
      marks: z.array(markSchema).max(40).optional(),
    }),
    output: z.object({ id: z.string(), sent: z.boolean() }),
  },
  /** Adds the user's reply to a comment's thread; sent to the agent when the comment was. */
  "designs.replyComment": {
    input: z.object({ id: z.string(), body: z.string().trim().min(1).max(4000) }),
    output: z.object({ id: z.string(), sent: z.boolean() }),
  },
  /** A screen's versions, newest first. */
  "designs.screenVersions": {
    input: z.object({ designId: z.string(), screenId: z.string().regex(DESIGN_SCREEN_ID) }),
    output: z.object({ versions: z.array(z.object({ version: z.number(), createdAt: z.number(), by: z.enum(["user", "agent", ""]), note: z.string(), viewport: z.string(), url: z.string() })) }),
  },
  /** Puts an older version back as the screen's newest. */
  "designs.restoreVersion": {
    input: z.object({ designId: z.string(), screenId: z.string().regex(DESIGN_SCREEN_ID), version: z.number().int().min(1) }),
    output: z.object({ ok: z.boolean(), version: z.number() }),
  },
  /** An element's text the user edited right on the canvas, as inner HTML before and after. */
  "designs.editText": {
    input: z.object({ designId: z.string(), screenId: z.string().regex(DESIGN_SCREEN_ID), before: z.string().min(1).max(MAX_EDIT_TEXT), after: z.string().max(MAX_EDIT_TEXT) }),
    output: z.object({ ok: z.boolean(), reason: z.enum(["missing", "ambiguous", "markup"]).optional() }),
  },
  "designs.sendComment": {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  "designs.resolveComment": {
    input: z.object({ id: z.string(), resolved: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
  },
  "designs.deleteComment": {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
});
