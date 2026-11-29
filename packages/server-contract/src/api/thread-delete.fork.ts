import type { OperationResponse } from "./operation.js";

/**
 * The thread delete's answer. `recentlyDeleted`: a plugin kept the thread
 * instead of deleting it for good (Studio's Recently deleted); bb deletes it
 * at `purgeAt` (ms) unless it is restored. Absent: it was deleted for good.
 */
export type DeleteThreadResponse = OperationResponse & {
  recentlyDeleted?: { keepDays: number; purgeAt: number };
};
