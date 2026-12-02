import { type Command, InvalidArgumentError } from "commander";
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
  const milliseconds = Math.round(seconds * 1000);
  // undici treats a 0 ms timeout as no timeout at all, so anything that rounds
  // below 1 ms is refused rather than silently becoming unlimited.
  if (!Number.isFinite(seconds) || milliseconds < 1) {
    throw new InvalidArgumentError(
      "Give the timeout in seconds, at least 0.001.",
    );
  }
  return milliseconds;
}

/**
 * Makes every request allowed `timeoutMs` to receive its response headers and
 * returns a function that undoes it.
 *
 * This swaps undici's global dispatcher, so it changes the headers timeout for
 * every request in the whole process until it is undone, not just the
 * export's. That is fine for `bb server export`, a one-shot CLI command that
 * makes no other requests meanwhile. Do not use it in a long-running process.
 */
function raiseHeadersTimeout(timeoutMs: number): () => void {
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(
    previous.compose(
      (dispatch) => (options, handler) =>
        dispatch({ ...options, headersTimeout: timeoutMs }, handler),
    ),
  );
  return () => setGlobalDispatcher(previous);
}

function timeoutMsOf(timeout: number | undefined): number {
  return timeout ?? SERVER_EXPORT_DEFAULT_TIMEOUT_SECONDS * 1000;
}

/** Runs `task` with the raised headers timeout (process-wide; see above). */
export async function withServerExportTimeout<T>(
  timeout: number | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const restore = raiseHeadersTimeout(timeoutMsOf(timeout));
  try {
    return await task();
  } finally {
    restore();
  }
}

let restoreAfterExport: (() => void) | null = null;

/**
 * Commander preAction hook for `bb server export`: raises the headers timeout
 * (process-wide; see raiseHeadersTimeout) to the command's --timeout. The
 * postAction hook restores it. When the export fails the CLI exits, which
 * ends the process and its dispatcher with it.
 */
export function beginServerExportTimeout(
  _command: Command,
  actionCommand: Command,
): void {
  restoreAfterExport?.();
  const { timeout } = actionCommand.opts<{ timeout?: number }>();
  restoreAfterExport = raiseHeadersTimeout(timeoutMsOf(timeout));
}

export function endServerExportTimeout(): void {
  restoreAfterExport?.();
  restoreAfterExport = null;
}
