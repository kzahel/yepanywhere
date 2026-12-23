import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";

export class FileTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`File exceeds ${maxBytes} bytes`);
  }
}

/**
 * Read a file only if what was opened is a regular file, else null. Opening
 * without blocking and judging the descriptor means a FIFO, socket or device
 * put in a transcript or worktree can neither hang the server nor be read.
 * The path must already be resolved: a link in its last place is refused.
 */
export async function readRegularFile(
  path: string,
  maxBytes?: number,
): Promise<Buffer | null> {
  const handle = await open(
    path,
    constants.O_RDONLY |
      (process.platform === "win32"
        ? 0
        : constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  try {
    return await readRegularHandle(handle, maxBytes);
  } finally {
    await handle.close();
  }
}

/**
 * The content of an open regular file as of its current size, else null. A
 * file growing meanwhile yields no more than that, so `maxBytes` holds.
 * Throws {@link FileTooLargeError} above it, before reading anything.
 */
export async function readRegularHandle(
  handle: FileHandle,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<Buffer | null> {
  const stats = await handle.stat();
  if (!stats.isFile()) return null;
  if (stats.size > maxBytes) throw new FileTooLargeError(stats.size, maxBytes);
  const buffer = Buffer.alloc(stats.size);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      length,
      buffer.length - length,
      length,
    );
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}
