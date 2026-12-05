// Shared router types, role definitions, and built-in defaults.
// Imported by both server and frontend: keep free of server/SDK value imports.

export const ROUTER_ROLES = ["primary", "design", "second-opinion", "cheap-fast", "bulk-tokens"] as const;
export type RouterRole = (typeof ROUTER_ROLES)[number];

export const MODEL_FAMILIES = ["gemini", "gpt", "claude", "deepseek", "qwen", "other"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export const PERMISSION_MODES = ["auto", "accept-edits", "full"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const ROUTER_CHANGED_CHANNEL = "studio:router:changed";
export const ROUTER_NOTICE_CHANNEL = "studio:router:notice";

export const ROLE_LABELS: Record<RouterRole, string> = {
  primary: "Primary",
  design: "Design",
  "second-opinion": "Second opinion",
  "cheap-fast": "Cheap & fast",
  "bulk-tokens": "Bulk tokens",
};

export interface CandidateCapabilities {
  permissionModes: PermissionMode[];
  fork: boolean;
  vision: boolean;
  web: boolean;
  tools: boolean;
  local: boolean;
}

export interface BuiltinCandidate {
  /** Stable key: "<providerId>/<model>". */
  key: string;
  providerId: string;
  /** Alternate provider IDs that may host this same model on a BB host. */
  providerAliases?: readonly string[];
  model: string;
  label: string;
  family: ModelFamily;
  capabilities: Omit<CandidateCapabilities, "permissionModes">;
}

export const BUILTIN_CANDIDATES: Readonly<Record<string, BuiltinCandidate>> = {
  "antigravity/gemini-4-neon": {
    key: "antigravity/gemini-4-neon",
    providerId: "antigravity",
    providerAliases: ["acp-antigravity"],
    model: "gemini-4-neon",
    label: "Gemini 4 Neon",
    family: "gemini",
    capabilities: { fork: true, vision: true, web: true, tools: true, local: false },
  },
  "codex/gpt-6.2-astra": {
    key: "codex/gpt-6.2-astra",
    providerId: "codex",
    model: "gpt-6.2-astra",
    label: "GPT-6.2 Astra",
    family: "gpt",
    capabilities: { fork: true, vision: true, web: true, tools: true, local: false },
  },
  "claude-code/claude-opus-5-5": {
    key: "claude-code/claude-opus-5-5",
    providerId: "claude-code",
    providerAliases: ["claude"],
    model: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    family: "claude",
    capabilities: { fork: true, vision: true, web: true, tools: true, local: false },
  },
  "codex/gpt-6.2-sol": {
    key: "codex/gpt-6.2-sol",
    providerId: "codex",
    model: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    family: "gpt",
    capabilities: { fork: true, vision: true, web: true, tools: true, local: false },
  },
  "claude-code/claude-sonnet-5-5": {
    key: "claude-code/claude-sonnet-5-5",
    providerId: "claude-code",
    providerAliases: ["claude"],
    model: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    family: "claude",
    capabilities: { fork: true, vision: true, web: true, tools: true, local: false },
  },
  "deepseek/deepseek-v4.1-flash": {
    key: "deepseek/deepseek-v4.1-flash",
    providerId: "deepseek",
    providerAliases: ["acp-opencode", "opencode"],
    model: "deepseek-v4.1-flash",
    label: "DeepSeek v4.1 Flash",
    family: "deepseek",
    capabilities: { fork: false, vision: false, web: false, tools: true, local: false },
  },
  "antigravity/gemini-4-hydrogen": {
    key: "antigravity/gemini-4-hydrogen",
    providerId: "antigravity",
    providerAliases: ["acp-antigravity"],
    model: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    family: "gemini",
    capabilities: { fork: true, vision: true, web: true, tools: true, local: false },
  },
  "claude-code/claude-haiku-5-5": {
    key: "claude-code/claude-haiku-5-5",
    providerId: "claude-code",
    providerAliases: ["claude"],
    model: "claude-haiku-5-5",
    label: "Claude Haiku 5.5",
    family: "claude",
    capabilities: { fork: true, vision: true, web: true, tools: true, local: false },
  },
  "local/qwen4-35b-a3b": {
    key: "local/qwen4-35b-a3b",
    providerId: "local",
    providerAliases: ["ollama", "lmstudio", "acp-opencode", "pi"],
    model: "qwen4-35b-a3b",
    label: "Local Qwen4 35B-A3B",
    family: "qwen",
    capabilities: { fork: false, vision: false, web: false, tools: true, local: true },
  },
};

export const DEFAULT_ROLE_ROSTER: Record<RouterRole, readonly string[]> = {
  primary: [
    "antigravity/gemini-4-neon",
    "codex/gpt-6.2-astra",
    "claude-code/claude-opus-5-5",
    "codex/gpt-6.2-sol",
  ],
  design: [
    "claude-code/claude-opus-5-5",
    "claude-code/claude-sonnet-5-5",
    "antigravity/gemini-4-neon",
    "codex/gpt-6.2-astra",
  ],
  "second-opinion": [
    "codex/gpt-6.2-astra",
    "claude-code/claude-opus-5-5",
    "antigravity/gemini-4-neon",
  ],
  "cheap-fast": [
    "deepseek/deepseek-v4.1-flash",
    "antigravity/gemini-4-hydrogen",
    "claude-code/claude-haiku-5-5",
    "local/qwen4-35b-a3b",
  ],
  "bulk-tokens": [
    "local/qwen4-35b-a3b",
    "deepseek/deepseek-v4.1-flash",
    "antigravity/gemini-4-hydrogen",
  ],
};

export function isRouterRole(value: string): value is RouterRole {
  return (ROUTER_ROLES as readonly string[]).includes(value);
}

export function inferFamily(providerId: string, model: string): ModelFamily {
  const text = `${providerId}/${model}`.toLowerCase();
  if (text.includes("gemini")) return "gemini";
  if (text.includes("claude") || text.includes("opus") || text.includes("sonnet") || text.includes("haiku")) return "claude";
  if (text.includes("gpt") || text.includes("codex") || text.includes("o1") || text.includes("o3") || text.includes("o4")) return "gpt";
  if (text.includes("deepseek")) return "deepseek";
  if (text.includes("qwen")) return "qwen";
  return "other";
}

export function candidateKey(providerId: string, model: string): string {
  return `${providerId}/${model}`;
}

export function parseCandidateKey(key: string): { providerId: string; model: string } | null {
  const trimmed = key.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const providerId = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!providerId || !model) return null;
  return { providerId, model };
}
