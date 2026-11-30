// Recently deleted on the Conversations page (src/bot-trash.ts): what was
// deleted on the desktop, with the CLI or on the phone, kept until BB deletes
// it for good. The Bot's conversations and threads of no Bot. Restore brings
// it back with what went with it; Delete permanently asks once more (the
// button arms for a few seconds), then BB deletes it now.
import { useEffect, useState } from "react";
import { Button } from "../../kit/ui/button";
import { errorMessage } from "../../kit/format";
import { BotPageGroup, BotPageRow } from "../bot-page";
import { useCall, useLive } from "../live";
import { shortDate } from "./finish";

const DAY_MS = 86_400_000;
/** How long "Delete permanently" stays armed after the first click. */
export const DELETE_ARM_MS = 4_000;

export function daysLeft(purgeAt: number, now: number): string {
  const days = Math.max(0, Math.ceil((purgeAt - now) / DAY_MS));
  return days === 0 ? "Deleted today" : `${days} day${days === 1 ? "" : "s"} left`;
}

export function RecentlyDeleted({ botId, words, onChanged }: { botId: string | null; words: readonly string[]; onChanged(): void }) {
  const call = useCall();
  const live = useLive("bot_deleted_all", {}, { pollMs: 60_000 });
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [armed, setArmed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(null), DELETE_ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  const now = Date.now();
  const rows = (live.data?.threads ?? []).filter((row) => (row.botId === null || botId === null || row.botId === botId)
    && words.every((word) => row.title.toLowerCase().includes(word)));
  if (!rows.length && !error) return null;
  const run = async (threadId: string, method: "bot_restore" | "bot_delete_now", failed: string) => {
    if (busy.has(threadId)) return;
    setError(null);
    setBusy((current) => new Set(current).add(threadId));
    try {
      await call(method, { threadId });
      onChanged();
    } catch (cause) {
      setError(errorMessage(cause) || failed);
    } finally {
      setBusy((current) => { const next = new Set(current); next.delete(threadId); return next; });
      setArmed(null);
      live.refresh();
    }
  };
  return (
    <BotPageGroup title="Recently deleted" count={rows.length}>
      {error ? <p role="alert" className="px-2 text-sm text-destructive">{error}</p> : null}
      {rows.map((row) => {
        const pending = busy.has(row.threadId);
        return (
          <BotPageRow key={row.threadId} testId="conversations-deleted" data={{ "data-thread-id": row.threadId }} icon="Trash2"
            title={row.title} titleText={row.title} muted
            detail={`Deleted ${shortDate(row.deletedAt, now)}${row.workers ? ` · ${row.workers} more with it` : ""}`}
            meta={daysLeft(row.purgeAt, now)}
            actions={<>
              <Button type="button" variant="outline" size="sm" data-testid="conversations-restore" disabled={pending} className="h-7 px-2.5 text-xs font-normal"
                onClick={() => void run(row.threadId, "bot_restore", "It didn't come back.")}>Restore</Button>
              <Button type="button" variant={armed === row.threadId ? "destructive" : "ghost"} size="sm" data-testid="conversations-delete-now" disabled={pending}
                className="h-7 px-2.5 text-xs font-normal"
                onClick={() => (armed === row.threadId ? void run(row.threadId, "bot_delete_now", "It wasn't deleted.") : setArmed(row.threadId))}>
                {armed === row.threadId ? "Delete for good" : "Delete permanently"}
              </Button>
            </>} />
        );
      })}
    </BotPageGroup>
  );
}
