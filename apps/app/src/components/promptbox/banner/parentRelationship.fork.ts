export type ParentRelationship = "parent" | "fork" | "reply";

export function parentRelationship(
  originKind: string | null,
  originPluginId: string | null | undefined,
): ParentRelationship {
  if (originKind !== "fork") return "parent";
  return originPluginId ? "reply" : "fork";
}

export const REPLY_COPY = {
  verb: "Reply to",
  bodyLead: "This thread replies to ",
  icon: "ArrowTurnBackward",
} as const;
