// The ask workbench tab (design 6c): beside a thread it reads that thread
// and offers Add to thread; on a Studio page it is the same view without it.
import { useBbNavigate, type JsonValue } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { askTabParams } from "./open";
import { AskView } from "./AskView";

export function AskTab({ threadId = null, params }: { threadId?: string | null; params: JsonValue | null }) {
  const navigate = useBbNavigate();
  const openThread = (threadId: string) => navigate.toThread(threadId);
  const opened = askTabParams(params)?.id ?? null;
  const [id, setId] = useState(opened);
  useEffect(() => setId(opened), [opened]);
  if (!id) return <p className="p-5 text-[13px] text-muted-foreground">Ask from the sidebar's Ask field (⌘J), or type /btw and a question in a thread.</p>;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <AskView id={id} layout="tab" besideThreadId={threadId} onOpenThread={openThread} onReplaced={setId} />
    </div>
  );
}
