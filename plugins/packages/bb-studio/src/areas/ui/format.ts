/** Formats an epoch timestamp as 24-hour `HH:MM` (monospace friendly). */
export function formatTimeHM(at: number, timeZone?: string): string {
  try {
    return new Date(at).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    const d = new Date(at);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
}

/** Builds a BB thread path, with `#msg=<seq>` when a transcript sequence is known. */
export function threadTranscriptPath(threadId: string, messageSeq: number | null | undefined): string {
  const base = `/threads/${encodeURIComponent(threadId)}`;
  return typeof messageSeq === "number" && Number.isFinite(messageSeq) ? `${base}#msg=${messageSeq}` : base;
}
