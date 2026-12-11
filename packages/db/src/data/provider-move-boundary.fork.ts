// Provider moves (apps/server/src/services/threads/thread-provider-move.fork.ts)
// record a completed system/operation event with this operation name. Like a
// context clear, it ends the previous provider session so the thread never
// resumes an older providerThreadId after moving — without emitting a
// context_clear event that would hide earlier timeline history.
export const FORK_PROVIDER_MOVE_OPERATION = "thread/provider-move";
