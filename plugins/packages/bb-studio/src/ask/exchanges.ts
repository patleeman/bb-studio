// An ask's exchanges, read from its thread's events (Ask v1): each turn's
// question (the user-visible text of the turn request), its answer as it
// streams (message deltas, then the completed message), the tools it called,
// and whether the turn is done. Reading the events rather than the timeline
// shows the first words the moment the provider sends them.
import { toolLabel } from "./answer";

export interface AskEvent { seq: number | string; type: string; data?: unknown }

export interface AskExchange {
  question: string;
  answer: string;
  /** Tool labels this turn called, first use first. */
  tools: string[];
  /** The tool running now, as a label ("web"), while the answer waits on it. */
  running: string | null;
  done: boolean;
  failed: string | null;
}

interface Message { id: string; text: string; after: number }

/** Where one ask's parse got to, so the next read only parses newer events. */
export interface ExchangeState {
  seq: number;
  turns: {
    question: string; messages: Message[]; tools: string[]; toolCount: number;
    /** Tool items counted (a provider may send one only as completed: Codex's web search). */
    seen: Set<string>;
    running: Map<string, string>; done: boolean; failed: string | null;
  }[];
}

export function emptyState(): ExchangeState { return { seq: 0, turns: [] }; }

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

/** Counts a tool item once, by its id (an item without one counts each time). */
function counted(turn: ExchangeState["turns"][number], item: Record<string, unknown>, label: string): void {
  if (typeof item.id === "string") {
    if (turn.seen.has(item.id)) return;
    turn.seen.add(item.id);
  }
  turn.toolCount += 1;
  if (!turn.tools.includes(label)) turn.tools.push(label);
}

/** The question a turn request carries: its user-visible text parts (agent-only notes left out). */
export function requestText(data: unknown): string {
  const input = record(data).input;
  if (!Array.isArray(input)) return "";
  return input
    .map(record)
    .filter((part) => part.type === "text" && part.visibility !== "agent-only" && typeof part.text === "string")
    .map((part) => (part.text as string).trim())
    .filter(Boolean)
    .join("\n\n");
}

/** Folds newer events into the state (in seq order; older ones are skipped). */
export function foldEvents(state: ExchangeState, events: readonly AskEvent[]): ExchangeState {
  for (const event of events) {
    const seq = Number(event.seq);
    if (!Number.isFinite(seq) || seq <= state.seq) continue;
    state.seq = seq;
    const data = record(event.data);
    const turn = state.turns.at(-1);
    switch (event.type) {
      case "client/turn/requested": {
        // A relayed message (another thread's tell) isn't a question of the user's.
        if (data.senderThreadId) break;
        const question = requestText(data);
        if (!question) break;
        state.turns.push({ question, messages: [], tools: [], toolCount: 0, seen: new Set(), running: new Map(), done: false, failed: null });
        break;
      }
      case "item/started": {
        if (!turn) break;
        const item = record(data.item);
        if (item.type === "agentMessage" && typeof item.id === "string") {
          if (!turn.messages.some((each) => each.id === item.id)) turn.messages.push({ id: item.id, text: typeof item.text === "string" ? item.text : "", after: turn.toolCount });
          break;
        }
        const label = toolLabel({ type: item.type as string, tool: item.tool as string, server: item.server as string });
        if (label) {
          counted(turn, item, label);
          if (typeof item.id === "string") turn.running.set(item.id, label);
        }
        break;
      }
      case "item/agentMessage/delta": {
        if (!turn || typeof data.itemId !== "string" || typeof data.delta !== "string") break;
        let message = turn.messages.find((each) => each.id === data.itemId);
        if (!message) { message = { id: data.itemId, text: "", after: turn.toolCount }; turn.messages.push(message); }
        message.text += data.delta;
        break;
      }
      case "item/completed": {
        if (!turn) break;
        const item = record(data.item);
        if (typeof item.id === "string") turn.running.delete(item.id);
        // A tool that only completes (never started) still counts.
        const label = item.type === "agentMessage" ? null : toolLabel({ type: item.type as string, tool: item.tool as string, server: item.server as string });
        if (label) counted(turn, item, label);
        if (item.type === "agentMessage" && typeof item.id === "string" && typeof item.text === "string") {
          const message = turn.messages.find((each) => each.id === item.id);
          if (message) message.text = item.text;
          else turn.messages.push({ id: item.id, text: item.text, after: turn.toolCount });
        }
        break;
      }
      case "turn/completed": {
        if (!turn) break;
        turn.done = true;
        turn.running.clear();
        const status = data.status;
        if (typeof status === "string" && status !== "completed") turn.failed = status === "interrupted" ? "Stopped." : `The answer ${status}.`;
        break;
      }
      case "system/error": {
        if (!turn) break;
        const message = typeof data.message === "string" ? data.message : "The answer failed.";
        turn.failed = message.slice(0, 300);
        break;
      }
      default:
        break;
    }
  }
  return state;
}

/**
 * The exchanges. A turn's answer is the text written after its last tool
 * call (the "Let me look that up" before a search is dropped once the answer
 * comes); while a tool still runs, the text so far shows with the tool's label.
 */
export function exchangesOf(state: ExchangeState): AskExchange[] {
  return state.turns.map((turn) => {
    const written = turn.messages.filter((message) => message.text.trim());
    const finalFrom = written.length ? Math.max(...written.map((message) => message.after)) : 0;
    const settled = turn.done || turn.running.size === 0;
    const shown = settled && finalFrom === turn.toolCount ? written.filter((message) => message.after === finalFrom) : written.slice(-1);
    return {
      question: turn.question,
      answer: shown.map((message) => message.text.trim()).join("\n\n"),
      tools: [...turn.tools],
      running: turn.done ? null : [...turn.running.values()].at(-1) ?? null,
      done: turn.done,
      failed: turn.failed,
    };
  });
}
