// studio_tool_search, studio_tool_describe and studio_tool_call: how a session
// on a provider that loads every tool up front (Pi, ACP agents), or in lean
// mode, reaches the Studio tools its kind has on demand (src/tool-scope.ts).
// Search takes a query, describe ids, call an id and its args.
// A call runs the tool's own handler with its own zod check, as BB would.
import { z } from "zod";
import { ALIASES, presentScope } from "./merged-tools";
import { searchScoped, type Scope } from "./tool-scope";

interface BookTool { name: string; description: string; parameters: { toJSONSchema?: () => unknown } }
interface Book { get(name: string): BookTool | null; run(name: string, input: unknown, ctx: unknown, as?: string): Promise<unknown> }
interface ToolCtx { threadId?: string; projectId?: string }
interface Registrar { agents: { registerTool(tool: never): unknown } }

const MAX_SCOPES = 500;
export const MAX_DESCRIBE = 8;

/** The last scope each thread's session was configured with. */
export class ScopeMemory {
  private readonly scopes = new Map<string, { scope: Scope; providerId: string; model: string | null; projectId?: string }>();

  /** Keeps the provider, model, and project the scope was worked out for. */
  remember(threadId: string, scope: Scope, session: { providerId: string; model: string | null; projectId?: string }): void {
    this.scopes.delete(threadId);
    this.scopes.set(threadId, { scope, ...session });
    while (this.scopes.size > MAX_SCOPES) this.scopes.delete(this.scopes.keys().next().value!);
  }

  get(threadId: string): Scope | undefined {
    return this.scopes.get(threadId)?.scope;
  }

  projectId(threadId: string): string | undefined {
    return this.scopes.get(threadId)?.projectId;
  }

  session(threadId: string): { providerId: string; model: string | null } | undefined {
    const entry = this.scopes.get(threadId);
    return entry ? { providerId: entry.providerId, model: entry.model } : undefined;
  }
}

export interface ScopedToolsApi {
  search(input: { threadId: string; query?: string }): Promise<{ text: string; isError?: boolean }>;
  describe(input: { threadId: string; ids: string[] }): Promise<{ text: string; isError?: boolean }>;
  call(input: { threadId: string; id: string; args?: Record<string, unknown> }): Promise<{ text: string; isError?: boolean }>;
}

function formatToolRunResult(result: unknown): { text: string; isError?: boolean } {
  if (typeof result === "string") return { text: result };
  if (result && typeof result === "object" && "content" in result && Array.isArray((result as { content?: unknown }).content)) {
    const content = (result as { content: Array<{ type?: unknown; text?: unknown }> }).content;
    const texts = content
      .filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string);
    const text = texts.length > 0 ? texts.join("\n") : JSON.stringify(result);
    const isError = (result as { isError?: unknown }).isError === true;
    return isError ? { text, isError: true } : { text };
  }
  return { text: result === undefined ? "" : JSON.stringify(result) };
}

export function registerScopedTools(bb: Registrar, deps: {
  book: Book;
  scopes: ScopeMemory;
  /** The input schema the agent reads: the slimmed one when smaller; a merged tool's, for the ops this thread may run. */
  schemaFor(name: string, ops: ReadonlyMap<string, string[]>): unknown;
  /** Works a thread's scope out again (after Studio reloaded mid-session). */
  recompute(threadId: string, projectId: string | undefined): Promise<Scope | null>;
}): ScopedToolsApi {
  const scopeOf = async (ctx: ToolCtx): Promise<Scope | null> => (ctx.threadId ? deps.scopes.get(ctx.threadId) ?? await deps.recompute(ctx.threadId, ctx.projectId) : null);
  // The trio reaches the on-demand tools and, for an agent that searches anyway, the loaded ones.
  const own = (name: string) => !name.startsWith("studio_tool_");
  /** Old names in the thread's scope: still callable by name for one release (src/merged-tools.ts ALIASES). */
  const reachable = (scope: Scope | null): string[] => (scope ? [...scope.onDemand, ...scope.loaded].filter((name) => own(name) && deps.book.get(name)) : []);
  /** What the thread sees: merged names, on demand first, then loaded. */
  const presented = (scope: Scope | null) => {
    const view = presentScope(scope ?? { loaded: [], onDemand: [] });
    return { names: [...view.onDemand, ...view.loaded].filter((name) => own(name) && deps.book.get(name)), loaded: new Set(view.loaded), ops: view.ops };
  };
  const error = (message: string) => JSON.stringify({ error: message });

  const executeSearch = async (input: { query?: string }, ctx: ToolCtx): Promise<string> => {
    const scope = await scopeOf(ctx);
    const view = presented(scope);
    const names = view.names;
    const loaded = view.loaded;
    const tools = searchScoped(names.map((name) => deps.book.get(name)!).map((tool) => ({ name: tool.name, description: tool.description })), input.query)
      .map((hit) => (loaded.has(hit.id) ? { ...hit, loaded: true } : hit));
    return JSON.stringify({ tools, total: names.length });
  };

  const executeDescribe = async (input: { ids: string[] }, ctx: ToolCtx): Promise<string> => {
    const scope = await scopeOf(ctx);
    const view = presented(scope);
    const names = new Set(view.names);
    const aliases = new Set(reachable(scope).filter((name) => !names.has(name)));
    const allowed = new Set([...names, ...aliases]);
    const tools = input.ids.filter((id) => allowed.has(id)).map((id) => {
      const tool = deps.book.get(id)!;
      const alias = aliases.has(id) ? ALIASES.get(id) : undefined;
      return { id, name: id, description: tool.description, inputSchema: deps.schemaFor(id, view.ops), ...(alias ? { replacedBy: `${alias.merged} { op: "${alias.op}" }` } : {}) };
    });
    const notFound = input.ids.filter((id) => !allowed.has(id));
    return JSON.stringify({ tools, notFound });
  };

  const executeCall = async (input: { id: string; args?: Record<string, unknown> }, ctx: ToolCtx): Promise<{ allowed: boolean; result: unknown }> => {
    const scope = await scopeOf(ctx);
    if (!presented(scope).names.includes(input.id) && !reachable(scope).includes(input.id)) {
      return { allowed: false, result: error(`${input.id} isn't available in this thread. Search with studio_tool_search.`) };
    }
    const projectId = ctx.projectId ?? (ctx.threadId ? deps.scopes.projectId(ctx.threadId) : undefined);
    const resolvedCtx: ToolCtx = projectId ? { ...ctx, projectId } : ctx;
    return { allowed: true, result: await deps.book.run(input.id, input.args ?? {}, resolvedCtx, input.id) };
  };

  bb.agents.registerTool({
    name: "studio_tool_search",
    description: "Find the Studio tools this thread can use (pages, memory, designs, apps, recordings…). Returns id, name and a one-line summary (loaded: true when you can also call it directly); empty query lists all. Next: studio_tool_describe, then studio_tool_call.",
    parameters: z.object({ query: z.string().max(500).optional().describe("Words to match; empty lists every tool") }),
    presentation: { label: { pending: "Finding tools", completed: "Found tools" } },
    execute: executeSearch,
  } as never);

  bb.agents.registerTool({
    name: "studio_tool_describe",
    description: `Input schemas for up to ${MAX_DESCRIBE} tool ids from studio_tool_search.`,
    parameters: z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_DESCRIBE).describe("Tool ids from studio_tool_search") }),
    presentation: { label: { pending: "Reading tool schemas", completed: "Read tool schemas" } },
    execute: executeDescribe,
  } as never);

  bb.agents.registerTool({
    name: "studio_tool_call",
    description: "Run one tool by its id from studio_tool_search, with arguments that match its input schema (studio_tool_describe).",
    parameters: z.object({ id: z.string().min(1).max(100), args: z.record(z.string(), z.unknown()).optional() }),
    presentation: { label: { pending: "Running a tool", completed: "Ran a tool" } },
    execute: async (input: { id: string; args?: Record<string, unknown> }, ctx: ToolCtx) => (await executeCall(input, ctx)).result,
  } as never);

  return {
    search: async ({ threadId, query }) => ({
      text: await executeSearch({ query }, { threadId }),
    }),
    describe: async ({ threadId, ids }) => ({
      text: await executeDescribe({ ids }, { threadId }),
    }),
    call: async ({ threadId, id, args }) => {
      try {
        const outcome = await executeCall({ id, args }, { threadId });
        if (!outcome.allowed) {
          return { text: String(outcome.result), isError: true };
        }
        return formatToolRunResult(outcome.result);
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };
}
