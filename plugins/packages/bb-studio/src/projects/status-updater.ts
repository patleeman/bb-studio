import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { askModel } from "../kit/decisions";
import type { StudioProjectStore } from "./store";

const DEBOUNCE_MS = 15_000;
const MIN_REFRESH_GAP_MS = 60_000;

export class ProjectStatusUpdater {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastRunAt = new Map<string, number>();

  constructor(
    private readonly deps: {
      bb: BbPluginApi;
      store: StudioProjectStore;
      resolveModel: () => Promise<{ providerId: string; hostId: string; model?: string } | null>;
      log?: (message: string) => void;
    },
  ) {}

  dispose(): void {
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  /** Schedules a debounced background status refresh for every Project attached to `threadId`. */
  onThreadIdle(threadId: string, lastAssistantText?: string | null, botId?: string | null): void {
    const projects = this.deps.store.projectsForThread(threadId);
    if (projects.length === 0) return;
    const snippet = (lastAssistantText ?? "").trim().replace(/\s+/g, " ").slice(0, 260);
    for (const project of projects) {
      if (snippet && !/^\[PASS\]$/i.test(snippet)) {
        // Keep worklog fresh immediately without waiting on an LLM call.
        const existing = this.deps.store.worklogForProject(project.id, 1)[0];
        if (!existing || existing.summary !== snippet || Date.now() - existing.createdAt > 60_000) {
          this.deps.store.logWork({
            projectId: project.id,
            threadId,
            botId: botId ?? null,
            summary: snippet,
          });
        }
      }
      this.scheduleRefresh(project.id);
    }
  }

  private scheduleRefresh(projectId: string): void {
    const last = this.lastRunAt.get(projectId) ?? 0;
    const wait = Math.max(DEBOUNCE_MS, MIN_REFRESH_GAP_MS - (Date.now() - last));
    const prev = this.pending.get(projectId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.pending.delete(projectId);
      void this.refreshNow(projectId).catch((err) => {
        this.deps.log?.(`Project status refresh failed for ${projectId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, wait);
    timer.unref?.();
    this.pending.set(projectId, timer);
  }

  /** Immediately synthesizes a crisp 2-line Current Status for a Project using the local decision model. */
  async refreshNow(projectId: string): Promise<string> {
    const detail = await this.deps.store.detailView(projectId);
    if (!detail) throw new Error(`Project not found: ${projectId}`);
    this.lastRunAt.set(detail.id, Date.now());
    const model = await this.deps.resolveModel();
    if (!model) return detail.statusSummary;

    const threadLines = detail.threads
      .slice(0, 8)
      .map((t) => `- [${t.status}] ${t.title}${t.botName ? ` (${t.botName})` : ""}${t.latest ? `: ${t.latest.slice(0, 140)}` : ""}`)
      .join("\n");
    const workLines = detail.worklog
      .slice(0, 8)
      .map((w) => `- ${w.summary.slice(0, 160)}`)
      .join("\n");
    const prompt = [
      `Summarize the current operational status of Studio Project "${detail.name}" in 1-2 crisp, concrete sentences (max 220 chars, plain text, no markdown bullets or headings).`,
      detail.brief ? `Project brief:\n${detail.brief.slice(0, 600)}` : "",
      threadLines ? `Active/recent threads:\n${threadLines}` : "",
      workLines ? `Recent work log:\n${workLines}` : "",
      detail.statusSummary ? `Previous status:\n${detail.statusSummary}` : "",
      "Focus on what is actively in flight, what just shipped, and any blocker needing attention.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const res = await askModel(
      this.deps.bb,
      {
        caller: "project-status",
        requestId: `${detail.id}:${Date.now()}`,
        hostId: model.hostId,
        providerId: model.providerId,
        prompt,
        ...(model.model ? { modelSelection: { providerId: model.providerId, model: model.model, reasoningLevel: null } } : {}),
      },
      AbortSignal.timeout(45_000),
    );
    const cleaned = (res.text ?? "").trim().replace(/\s+/g, " ").slice(0, 400);
    if (cleaned) {
      this.deps.store.update(detail.id, { statusSummary: cleaned });
    }
    return cleaned || detail.statusSummary;
  }
}
