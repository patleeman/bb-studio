import { InvalidArgumentError } from "commander";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";

/**
 * BB Studio fork: how long `bb server export` waits for the server to build
 * the archive. The server answers only once the whole archive is written
 * (about five minutes for a 3.4 GB server), longer than undici's default
 * 300 s headers timeout. The download itself keeps undici's idle body timeout,
 * so a stalled transfer still fails.
 */
export const SERVER_EXPORT_DEFAULT_TIMEOUT_SECONDS = 30 * 60;

export function parseServerExportTimeout(value: string): number {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new InvalidArgumentError("Give the timeout in seconds, above 0.");
  }
  return Math.round(seconds * 1000);
}

/** Runs `task` with every request allowed `timeoutMs` to receive its response headers. */
export async function withServerExportTimeout<T>(
  timeout: number | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const timeoutMs = timeout ?? SERVER_EXPORT_DEFAULT_TIMEOUT_SECONDS * 1000;
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(
    previous.compose(
      (dispatch) => (options, handler) =>
        dispatch({ ...options, headersTimeout: timeoutMs }, handler),
    ),
  );
  try {
    return await task();
  } finally {
    setGlobalDispatcher(previous);
  }
}
