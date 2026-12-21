import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { StudioProjectStore } from "./store";

export function registerProjectTools(
  bb: BbPluginApi,
  deps: {
    store: StudioProjectStore;
    botForThread?: (threadId: string | undefined) => string | null;
  },
): void {
  bb.agents.registerTool({
    name: "studio_project",
    description:
      "Read or update Studio Projects (shared Context Hubs across Bots & threads): list projects, get full brief/docs/repos/worklog, create a project, attach/detach this thread or a doc, update brief/status, or append to the worklog.",
    parameters: z.object({
      op: z.enum(["list", "get", "create", "attach", "detach", "update", "log"]),
      projectId: z.string().max(120).optional().describe("Project id (sproj_…) or slug."),
      name: z.string().max(120).optional(),
      brief: z.string().max(40_000).optional(),
      statusSummary: z.string().max(1_000).optional(),
      summary: z.string().max(1_000).optional().describe("Worklog entry summary (for op: log)."),
      itemKey: z.string().max(240).optional().describe("Optional Studio item key (e.g. pages:pg_…) to attach/detach instead of the current thread."),
    }),
    execute: async (input, ctx) => {
      if (input.op === "list") {
        const { projects } = await deps.store.listViews(false);
        if (projects.length === 0) return "No Studio Projects yet.";
        return projects
          .map(
            (p) =>
              `- ${p.name} (${p.id}, slug: ${p.slug}) · ${p.runningCount} running, ${p.needsYouCount} needs-you, ${p.threadCount} threads, ${p.itemCount} docs${p.statusSummary ? ` — ${p.statusSummary}` : ""}`,
          )
          .join("\n");
      }
      if (input.op === "create") {
        if (!input.name?.trim()) throw new Error("name is required for op: create");
        const created = deps.store.create({
          name: input.name,
          brief: input.brief,
          statusSummary: input.statusSummary,
        });
        if (ctx.threadId) deps.store.attachThread(created.id, ctx.threadId);
        return `Created Studio Project "${created.name}" (${created.id}) and attached this thread.`;
      }
      if (!input.projectId) throw new Error(`projectId is required for op: ${input.op}`);
      if (input.op === "get") {
        const detail = await deps.store.detailView(input.projectId);
        if (!detail) return `Project not found: ${input.projectId}`;
        const sections = [
          `# ${detail.name} (${detail.id})`,
          detail.statusSummary ? `Status: ${detail.statusSummary}` : "Status: (none yet)",
          detail.brief ? `\n## Brief\n${detail.brief}` : "",
          detail.repos.length
            ? `\n## Linked Repos\n${detail.repos.map((r) => `- ${r.repoName} (${r.bbProjectId}${r.repoPath ? ` @ ${r.repoPath}` : ""})`).join("\n")}`
            : "",
          detail.threads.length
            ? `\n## Threads (${detail.threads.length})\n${detail.threads.slice(0, 12).map((t) => `- [${t.status}] ${t.title} (${t.threadId}${t.botName ? `, ${t.botName}` : ""})${t.latest ? ` — ${t.latest}` : ""}`).join("\n")}`
            : "",
          detail.items.length
            ? `\n## Attached Docs (${detail.items.length})\n${detail.items.slice(0, 20).map((i) => `- [${i.kind}] ${i.title} (${i.itemKey})`).join("\n")}`
            : "",
          detail.worklog.length
            ? `\n## Recent Work Log\n${detail.worklog.slice(0, 10).map((w) => `- ${w.summary}${w.botName ? ` (${w.botName})` : ""}`).join("\n")}`
            : "",
        ];
        return sections.filter(Boolean).join("\n");
      }
      if (input.op === "attach") {
        if (input.itemKey) {
          deps.store.attachItem(input.projectId, input.itemKey);
          return `Attached ${input.itemKey} to ${input.projectId}.`;
        }
        if (!ctx.threadId) throw new Error("No threadId in context.");
        deps.store.attachThread(input.projectId, ctx.threadId);
        return `Attached thread ${ctx.threadId} to ${input.projectId}.`;
      }
      if (input.op === "detach") {
        if (input.itemKey) {
          deps.store.detachItem(input.projectId, input.itemKey);
          return `Detached ${input.itemKey} from ${input.projectId}.`;
        }
        if (!ctx.threadId) throw new Error("No threadId in context.");
        deps.store.detachThread(input.projectId, ctx.threadId);
        return `Detached thread ${ctx.threadId} from ${input.projectId}.`;
      }
      if (input.op === "update") {
        const updated = deps.store.update(input.projectId, {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.brief !== undefined ? { brief: input.brief } : {}),
          ...(input.statusSummary !== undefined ? { statusSummary: input.statusSummary } : {}),
        });
        return `Updated Studio Project "${updated.name}" (${updated.id}).`;
      }
      if (input.op === "log") {
        if (!input.summary?.trim()) throw new Error("summary is required for op: log");
        const entry = deps.store.logWork({
          projectId: input.projectId,
          summary: input.summary,
          threadId: ctx.threadId ?? null,
          botId: deps.botForThread?.(ctx.threadId) ?? null,
          ...(input.statusSummary !== undefined ? { statusSummary: input.statusSummary } : {}),
        });
        return `Logged work on ${entry.projectId}: ${entry.summary}`;
      }
      return "Unknown op.";
    },
  });
}
