/** A common in-memory identity. Store adapters keep each plugin's existing values. */
export interface Actor {
  kind: "user" | "agent" | "bot" | "cli" | "app" | "editor";
  id?: string;
  name?: string;
}

