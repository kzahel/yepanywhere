import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Read a file only if what was opened is a regular file, else null. Opening
 * without blocking and judging the descriptor means a FIFO, socket or device
 * put in a transcript or worktree can neither hang the server nor be read.
 * The path must already be resolved: a link in its last place is refused.
 */
export async function readRegularFile(path: string): Promise<Buffer | null> {
  const handle = await open(
    path,
    constants.O_RDONLY |
      (process.platform === "win32"
        ? 0
        : constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  try {
    return (await handle.stat()).isFile() ? await handle.readFile() : null;
  } finally {
    await handle.close();
  }
}
