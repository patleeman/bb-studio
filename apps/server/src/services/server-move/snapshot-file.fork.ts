// BB Studio fork: snapshot each plain server-owned file once, before the
// archive is written. The archive writer reads every file twice (once to
// plan its digest, once to stream it) and fails with digest_mismatch when a
// plugin rewrites the file in between (account-pool rewrites its
// hub-token-*.json files at any time). The archive is written from these
// private copies instead, which nothing else writes.
//
// One copy is one open file: a writer that replaces the file by rename does
// not affect it. A writer that rewrites the file in place can tear the copy,
// so the copy is checked against the source's size and modification time
// before and after, and taken again when they moved. Not ctime: it also moves
// when a writer renames over the file, which leaves the open copy intact.
import { constants, type BigIntStats } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname } from "node:path";

const COPY_CHUNK_BYTES = 256 * 1024;
const MAX_ATTEMPTS = 5;

export type SnapshotFileResult = "copied" | "missing";

function isErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

function sameVersion(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

async function copyOnce(
  sourcePath: string,
  destinationPath: string,
): Promise<"copied" | "missing" | "changed"> {
  const source = await open(
    sourcePath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    if (isErrorCode(error, "ENOENT")) {
      return null;
    }
    if (isErrorCode(error, "ELOOP")) {
      throw new Error(`${sourcePath} is a symbolic link`);
    }
    throw error;
  });
  if (source === null) {
    return "missing";
  }
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile()) {
      throw new Error(`${sourcePath} is not a regular file`);
    }
    const mode = Number(before.mode) & 0o777;
    const destination = await open(
      destinationPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
      0o600,
    );
    try {
      const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      let position = 0;
      for (;;) {
        const { bytesRead } = await source.read(
          buffer,
          0,
          COPY_CHUNK_BYTES,
          position,
        );
        if (bytesRead === 0) {
          break;
        }
        let written = 0;
        while (written < bytesRead) {
          const { bytesWritten } = await destination.write(
            buffer,
            written,
            bytesRead - written,
          );
          if (bytesWritten === 0) {
            throw new Error(`Could not write the snapshot of ${sourcePath}`);
          }
          written += bytesWritten;
        }
        position += bytesRead;
      }
      const after = await source.stat({ bigint: true });
      if (!sameVersion(before, after)) {
        return "changed";
      }
      await destination.chmod(mode);
      return "copied";
    } finally {
      await destination.close();
    }
  } finally {
    await source.close();
  }
}

/**
 * Copies `sourcePath` to `destinationPath` (a private snapshot) and returns
 * "missing" when the source no longer exists. Throws when the source is not a
 * regular file or keeps changing in place across every attempt.
 */
export async function snapshotServerFile(
  sourcePath: string,
  destinationPath: string,
  vanished?: {
    name: string;
    logger: { warn(object: object, message: string): void };
  },
): Promise<SnapshotFileResult> {
  await mkdir(dirname(destinationPath), { recursive: true });
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const result = await copyOnce(sourcePath, destinationPath);
    if (result === "missing") {
      await rm(destinationPath, { force: true });
      vanished?.logger.warn(
        { path: vanished.name },
        "Server export left out a file that disappeared during the export",
      );
    }
    if (result !== "changed") {
      return result;
    }
  }
  throw new Error(
    `${sourcePath} kept changing while the export copied it; try again`,
  );
}
