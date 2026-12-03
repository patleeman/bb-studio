// The form a background approval or question opens in its conversation's
// composer (src/needs-you/plugin-asks.ts): the question, what to know, one
// button per option, and the user's own answer when the ask allows one. The
// answer has ask-user-question's shape, so the phone draws and sends it the
// same way.
import { useState } from "react";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { GHOST_BUTTON, PRIMARY_BUTTON } from "../../kit/app/index";
import { APPROVAL_ASK_QUESTION_ID } from "../renderer";

type Option = { value: string; label: string; description?: string };
type Payload = { questions?: { id: string; prompt: string; shortLabel: string; options: Option[]; allowFreeText?: boolean }[]; detail?: string };

const OPTION = "rounded-lg border border-border px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-state-hover disabled:opacity-60";

/** The value a pick or a typed answer submits. */
export function approvalAnswer(answer: { option?: string; text?: string }) {
  const text = answer.text?.trim();
  return { answers: { [APPROVAL_ASK_QUESTION_ID]: { selected: answer.option ? [answer.option] : [], ...(text ? { freeText: text } : {}) } } };
}

export function ApprovalAskForm({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = interaction.payload as unknown as Payload;
  const question = payload.questions?.find((each) => each.id === APPROVAL_ASK_QUESTION_ID);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async (answer: { option?: string; text?: string }) => {
    setBusy(true);
    try { await submit(approvalAnswer(answer) as never); } finally { setBusy(false); }
  };
  if (!question) {
    return (
      <div className="studio-root flex items-center gap-3 p-4 text-sm text-muted-foreground">
        <span className="flex-1">This question can't be shown.</span>
        <button type="button" className={GHOST_BUTTON} onClick={() => void cancel()}>Dismiss</button>
      </div>
    );
  }
  return (
    <div className="studio-root flex max-h-[70vh] flex-col bg-background text-foreground" data-testid="approval-ask">
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <p className="text-xs font-medium text-muted-foreground">{question.shortLabel}</p>
        <h1 className="mt-0.5 text-sm font-semibold [text-wrap:pretty]">{question.prompt}</h1>
        {payload.detail ? <p className="mt-1.5 whitespace-pre-wrap text-sm text-muted-foreground" data-testid="approval-ask-detail">{payload.detail}</p> : null}
        <div className="mt-3 flex flex-wrap gap-2">
          {question.options.map((option) => (
            <button key={option.value} type="button" disabled={busy} className={OPTION} data-option={option.value} onClick={() => void send({ option: option.value })}>
              <span className="block font-medium">{option.label}</span>
              {option.description ? <span className="block text-xs text-muted-foreground">{option.description}</span> : null}
            </button>
          ))}
        </div>
        {question.allowFreeText ? (
          <form className="mt-3 flex gap-2" onSubmit={(event) => { event.preventDefault(); if (text.trim()) void send({ text }); }}>
            <input value={text} maxLength={4000} onChange={(event) => setText(event.target.value)} placeholder="Your answer" aria-label="Your answer"
              className="h-9 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2.5 text-sm outline-none focus:border-ring" />
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy || !text.trim()}>Send</button>
          </form>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center border-t border-border px-4 py-2.5">
        <button type="button" className={GHOST_BUTTON} disabled={busy} onClick={() => void cancel()}>Dismiss</button>
      </div>
    </div>
  );
}
