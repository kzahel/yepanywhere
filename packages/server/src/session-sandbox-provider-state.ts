import {
  constants as fsConstants,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ProviderName } from "@yep-anywhere/shared";
import { getDefaultCodexHomeDir } from "./projects/codex-scanner.js";
import { hasErrorCode } from "./utils/errorCode.js";

/**
 * The private provider home of a sandboxed session: what is copied into it
 * from the host at first launch, and the host Claude login shared with it
 * (topics/session-sandboxing.md).
 */

async function copyBootstrapEntry(
  sourceRoot: string,
  destinationRoot: string,
  entry: string,
): Promise<void> {
  const source = join(sourceRoot, entry);
  const destination = join(destinationRoot, entry);
  try {
    await lstat(source);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return;
    throw error;
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  // cp anchors relative links to the source path's parent. Canonicalize that
  // parent first: a symlinked harness home can have a different real parent.
  const canonicalSource = join(
    await realpath(dirname(source)),
    basename(source),
  );
  await cp(canonicalSource, destination, {
    recursive: true,
    force: false,
    errorOnExist: false,
    preserveTimestamps: true,
    dereference: false,
    verbatimSymlinks: false,
    mode: fsConstants.COPYFILE_FICLONE,
    // Plugin caches hold `.in_use/<pid>` markers that live host processes add
    // and delete; they describe the host, and copying them races their removal.
    filter: (path) => basename(path) !== HOST_PROCESS_MARKER_DIRECTORY,
  });
}

const HOST_PROCESS_MARKER_DIRECTORY = ".in_use";

export async function bootstrapProviderState(options: {
  provider: ProviderName;
  providerStateDir: string;
  privateClaudeJson: string;
}): Promise<void> {
  const marker = join(
    dirname(options.providerStateDir),
    `.ya-${options.provider === "codex" ? "codex" : "claude"}-sandbox-initialized`,
  );
  try {
    await stat(marker);
    return;
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
  }

  if (options.provider === "codex") {
    const source = getDefaultCodexHomeDir();
    for (const entry of [
      "auth.json",
      "config.toml",
      "models_cache.json",
      "plugins",
      "rules",
      "skills",
    ]) {
      await copyBootstrapEntry(source, options.providerStateDir, entry);
    }
  } else {
    // .credentials.json is shared, not copied: see sharedClaudeCredentials.
    const source = hostClaudeConfigDir();
    for (const entry of ["settings.json", "plugins", "skills"]) {
      await copyBootstrapEntry(source, options.providerStateDir, entry);
    }
    const hostClaudeJson = join(homedir(), ".claude.json");
    try {
      await copyFile(
        hostClaudeJson,
        options.privateClaudeJson,
        fsConstants.COPYFILE_FICLONE,
      );
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
      await writeEmptyFile(options.privateClaudeJson);
    }
    await chmod(options.privateClaudeJson, 0o600);
  }

  await writeEmptyFile(marker);
  await chmod(marker, 0o600);
}

function hostClaudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/**
 * The host's Claude login, mounted writable over the private config's
 * `.credentials.json`. Claude rotates its refresh token on every refresh and
 * the old one dies, so a private copy stops working as soon as either side
 * refreshes, and a sandbox refreshing first logs the host out. One shared
 * file keeps both current: Claude rewrites it in place and re-reads it when
 * another process refreshed first. Sandboxes can already read this file
 * through the read-only host view; sharing adds write access to it.
 */
export async function sharedClaudeCredentials(
  providerStateDir: string,
): Promise<{ source: string; target: string } | undefined> {
  const source = join(hostClaudeConfigDir(), ".credentials.json");
  try {
    // Claude itself refuses a symlinked credentials file.
    if (!(await lstat(source)).isFile()) return undefined;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const target = join(providerStateDir, ".credentials.json");
  // The bind needs an existing mount point; an older sandbox's stale copy
  // serves, and is hidden under the mount.
  await writeFile(target, "", { flag: "a", mode: 0o600 });
  return { source, target };
}

export async function writeEmptyFile(destination: string): Promise<void> {
  await copyFile("/dev/null", destination);
}

export async function hasClaudeJsonMountPoint(): Promise<boolean> {
  const destination = join(homedir(), ".claude.json");
  try {
    const info = await stat(destination);
    if (!info.isFile()) {
      throw new Error(
        `Cannot sandbox Claude because ${destination} is not a regular file`,
      );
    }
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}
