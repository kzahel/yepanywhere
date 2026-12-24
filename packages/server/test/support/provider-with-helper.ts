import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";

/** A provider CLI that starts a helper; see the fixture for its switches. */
export const standIn = fileURLToPath(
  new URL(
    "../sdk/providers/fixtures/provider-with-helper.mjs",
    import.meta.url,
  ),
);

/** The stand-in as a command in `dir`, without relying on its executable bit. */
export function standInCommand(dir: string, name = "stand-in"): string {
  const windows = process.platform === "win32";
  const command = join(dir, windows ? `${name}.cmd` : name);
  mkdirSync(dirname(command), { recursive: true });
  writeFileSync(
    command,
    windows
      ? `@"${process.execPath}" "${standIn}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${standIn}" "$@"\n`,
  );
  chmodSync(command, 0o755);
  return command;
}

function running(pids: number[]): number[] {
  return pids.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
}

/** The stand-in's pid and its helper's, once both are up. */
function readPids(dir: string): number[] {
  try {
    return JSON.parse(readFileSync(join(dir, "pids.json"), "utf8"));
  } catch {
    return [];
  }
}

/**
 * Start a stand-in in a new directory, wait for its helper, stop it, and
 * require both to end. Whatever fails, neither is left running.
 */
export async function expectTreeStops(
  start: (dir: string) => Promise<() => unknown>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ya-provider-stop-"));
  try {
    const stop = await start(dir);
    await vi.waitFor(() => expect(readPids(dir)).toHaveLength(2), {
      timeout: 20_000,
    });
    const pids = readPids(dir);
    expect(running(pids)).toEqual(pids);
    await stop();
    await vi.waitFor(() => expect(running(pids)).toEqual([]), {
      timeout: 8_000,
    });
  } finally {
    for (const pid of running(readPids(dir))) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
