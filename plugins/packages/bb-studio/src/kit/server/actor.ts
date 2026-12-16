/** A common in-memory identity. Store adapters keep each plugin's existing values. */
export interface Actor {
  kind: "user" | "agent" | "bot" | "cli" | "app" | "editor";
  id?: string;
  name?: string;
}

/** Maps an actor kind to a stored writer ("user" or "agent"). The CLI counts as an agent. */
export function writerKind(by: Actor["kind"]): "user" | "agent" {
  return by === "agent" || by === "cli" || by === "bot" ? "agent" : "user";
}

