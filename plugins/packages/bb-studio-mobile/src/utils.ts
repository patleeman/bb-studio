import { redactSecrets } from "./redact.js";

/** Serializes async tasks so read-modify-write operations cannot interleave. */
export function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const task = tail.then(fn);
    tail = task.catch(() => {});
    return task;
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function redactedErrorMessage(error: unknown): string {
  return redactSecrets(errorMessage(error));
}
