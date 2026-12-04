// The ask workbench tab (design 6c): beside a thread it reads that thread
// and offers Add to thread; on a Studio page it is the same view without it.
import { useBbNavigate, type JsonValue } from "@get-bb/plugin-sdk/app";
import { askTabParams } from "./open";
import { AskView } from "./AskView";

export function AskTab({ threadId = null, params }: { threadId?: string | null; params: JsonValue | null }) {
  const navigate = useBbNavigate();
  const openThread = (threadId: string) => navigate.toThread(threadId);
  const id = askTabParams(params)?.id ?? null;
  if (!id) return <p className="p-5 text-[13px] text-muted-foreground">No ask</p>;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <AskView key={id} id={id} layout="tab" besideThreadId={threadId} onOpenThread={openThread} />
    </div>
  );
}
