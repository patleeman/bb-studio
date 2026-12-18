import { Buffer } from "node:buffer";
import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ServerLogger } from "../../types.js";
import { pluginDirectory } from "./plugin-directory.js";

const PLUGIN_LOG_MAX_BYTES = 5 * 1024 * 1024;
const PLUGIN_LOG_FILE = "plugin.log";
const PLUGIN_LOG_ROTATED_FILE = "plugin.log.1";

type PluginLogLevel = "debug" | "info" | "warn" | "error";

export type PluginEventLog = Record<
  PluginLogLevel,
  (pluginId: string, message: string, error?: unknown) => void
>;

interface FileLogQueue {
  pending: string[];
  promise: Promise<void> | null;
}

const ensuredLogDirs = new Set<string>();
const approxFileBytes = new Map<string, number>();
const fileLogQueues = new Map<string, FileLogQueue>();

async function flushPluginLogQueue(
  dir: string,
  file: string,
  queue: FileLogQueue,
): Promise<void> {
  try {
    while (queue.pending.length > 0) {
      const batch = queue.pending.splice(0).join("");
      try {
        if (!ensuredLogDirs.has(dir)) {
          await mkdir(dir, { recursive: true });
          ensuredLogDirs.add(dir);
        }
        let currentBytes = approxFileBytes.get(file);
        if (currentBytes === undefined) {
          currentBytes = await stat(file).then(
            (info) => info.size,
            () => 0,
          );
        }
        if (currentBytes > PLUGIN_LOG_MAX_BYTES) {
          await rename(file, join(dir, PLUGIN_LOG_ROTATED_FILE)).catch(
            () => {},
          );
          currentBytes = 0;
        }
        await appendFile(file, batch, "utf8");
        approxFileBytes.set(
          file,
          currentBytes + Buffer.byteLength(batch, "utf8"),
        );
      } catch {
        ensuredLogDirs.delete(dir);
        approxFileBytes.delete(file);
      }
    }
  } finally {
    queue.promise = null;
    if (queue.pending.length === 0) {
      fileLogQueues.delete(file);
    }
  }
}

function appendPluginLogLine(
  dataDir: string,
  pluginId: string,
  level: PluginLogLevel,
  message: string,
  stack: string | null,
): void {
  const dir = pluginDirectory(dataDir, pluginId, "logs");
  const file = join(dir, PLUGIN_LOG_FILE);
  const line = `${JSON.stringify({
    ts: Date.now(),
    level,
    message,
    ...(stack === null ? {} : { stack }),
  })}\n`;
  let queue = fileLogQueues.get(file);
  if (queue === undefined) {
    queue = { pending: [], promise: null };
    fileLogQueues.set(file, queue);
  }
  queue.pending.push(line);
  if (queue.promise === null) {
    queue.promise = flushPluginLogQueue(dir, file, queue);
  }
}

export function createPluginEventLog(args: {
  dataDir: string;
  logger: ServerLogger;
}): PluginEventLog {
  function emit(level: PluginLogLevel) {
    return (pluginId: string, message: string, error?: unknown): void => {
      const line = `[plugin:${pluginId}] ${message}`;
      if (error === undefined) args.logger[level](line);
      else args.logger[level]({ err: error }, line);
      appendPluginLogLine(
        args.dataDir,
        pluginId,
        level,
        message,
        error instanceof Error && typeof error.stack === "string"
          ? error.stack
          : null,
      );
    };
  }
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
  };
}

export function logPluginBuildWarnings(args: {
  pluginLog: PluginEventLog;
  pluginId: string;
  warnings: readonly string[];
}): void {
  for (const warning of args.warnings) {
    args.pluginLog.warn(args.pluginId, warning);
  }
}

function splitLines(content: string): string[] {
  return content.split("\n").filter((line) => line.length > 0);
}

export async function readPluginLogTail(
  dataDir: string,
  pluginId: string,
  tail: number,
): Promise<string[]> {
  const dir = pluginDirectory(dataDir, pluginId, "logs");
  await fileLogQueues.get(join(dir, PLUGIN_LOG_FILE))?.promise;
  const lines: string[] = [];
  for (const name of [PLUGIN_LOG_ROTATED_FILE, PLUGIN_LOG_FILE]) {
    try {
      lines.push(...splitLines(await readFile(join(dir, name), "utf8")));
    } catch {}
  }
  return tail <= 0 ? [] : lines.slice(-tail);
}
