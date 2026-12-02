// Threads Studio holds still while it moves them (src/bot/main-move.ts). While
// a thread is held, Studio's own senders don't start turns there:
//  - Studio's scheduler (heartbeats, check-ins, reminders) keeps the run due
//    and tries again next minute (src/triggers/scheduler.ts);
//  - Signals wakes, runner reports and feed actions wait for the hold to end
//    (redirect) and go to the thread that replaced it, or to the same thread
//    when the move didn't happen.
// BB's own automations are paused by the move itself, and a message the user
// types into the old thread can't be held from a plugin: the move checks the
// old thread again before it archives it.
//
// In memory: a restart drops every hold, and the move that resumes holds again.

export const HELD_REASON = "Its thread is moving to another machine; the run goes out when the move ends.";
/** How long a sender waits for a hold before it sends to the thread as is. */
const WAIT_MS = 10 * 60_000;

type Hold = { promise: Promise<string>; resolve(threadId: string): void };

export class ThreadHolds {
  private readonly held = new Map<string, Hold>();

  hold(threadId: string): void {
    if (this.held.has(threadId)) return;
    let resolve!: (to: string) => void;
    const promise = new Promise<string>((done) => { resolve = done; });
    this.held.set(threadId, { promise, resolve });
  }

  /** Ends the hold: waiting senders go to `to` (the thread that replaced it), else to the thread itself. */
  release(threadId: string, to?: string | null): void {
    const hold = this.held.get(threadId);
    if (!hold) return;
    this.held.delete(threadId);
    hold.resolve(to ?? threadId);
  }

  isHeld(threadId: string): boolean { return this.held.has(threadId); }

  /** The thread to send to: right away when it isn't held, else once the hold ends (at most `waitMs`). */
  async redirect(threadId: string, waitMs = WAIT_MS): Promise<string> {
    const hold = this.held.get(threadId);
    if (!hold) return threadId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string>((done) => { timer = setTimeout(() => done(threadId), waitMs); timer.unref?.(); });
    try { return await Promise.race([hold.promise, timeout]); } finally { if (timer) clearTimeout(timer); }
  }
}

/** The one set of holds every sender in this Studio reads. */
export const threadHolds = new ThreadHolds();
