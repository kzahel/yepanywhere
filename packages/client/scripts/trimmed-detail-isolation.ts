import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

/**
 * Keeps the trimmed-detail acceptance run away from the developer's own
 * provider histories, YA profile and running server.
 */
const REAL_HOME = userInfo().homedir;
const PRIVATE_DIRECTORIES = [
  ".claude",
  ".codex",
  ".gemini",
  ".pi",
  ".yep-anywhere",
].map((name) => join(REAL_HOME, name));
const LIVE_PORT = 3400;

/**
 * A Node executable for everything the run starts apart from the browser. On
 * macOS the kernel kills it the moment it reads, lists or writes a private
 * directory, or connects to the live port, so a run that finishes did none of
 * these. Elsewhere it is plain Node and only `changedFilesNaming` applies.
 */
export function guardedNode(root: string): {
  executable: string;
  enforced: boolean;
} {
  if (process.platform !== "darwin")
    return { executable: process.execPath, enforced: false };
  const profile = join(root, "guard.sb");
  const kill = "(with send-signal SIGKILL)";
  writeFileSync(
    profile,
    `(version 1)
(allow default)
(deny file-read* file-write* ${PRIVATE_DIRECTORIES.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ")} (literal ${JSON.stringify(`${REAL_HOME}/.claude.json`)}) ${kill})
(deny network-outbound (remote ip "localhost:${LIVE_PORT}") ${kill})
`,
  );
  const executable = join(root, "guarded-node");
  writeFileSync(
    executable,
    `#!/bin/sh\nexec /usr/bin/sandbox-exec -f '${profile}' '${process.execPath}' "$@"\n`,
    { mode: 0o755 },
  );
  // Prove that the guard bites before relying on it.
  const attempts = [
    ...PRIVATE_DIRECTORIES.filter((path) => existsSync(path)).map(
      (path) => `require("node:fs").readdirSync(${JSON.stringify(path)})`,
    ),
    `require("node:net").connect(${LIVE_PORT}, "127.0.0.1").on("error", () => {})`,
  ];
  for (const attempt of attempts)
    if (spawnSync(executable, ["-e", attempt]).signal !== "SIGKILL")
      throw new Error(`The isolation guard allowed: ${attempt}`);
  const allowed = spawnSync(executable, ["-e", "process.exit(0)"]);
  if (allowed.status !== 0)
    throw new Error(`Guarded Node does not start: ${allowed.stderr}`);
  return { executable, enforced: true };
}

/**
 * Files changed in the private directories since `since`, and those of them
 * whose path names this run. Other sessions write there all the time, so only
 * the second count can be this run's doing. Reads paths and times, no content.
 */
export function changedFiles(since: string, names: readonly string[]) {
  const roots = PRIVATE_DIRECTORIES.filter((path) => existsSync(path));
  const found = roots.length
    ? spawnSync("find", [...roots, "-type", "f", "-newer", since, "-print"], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }).stdout.split("\n")
    : [];
  const changed = found.filter(Boolean);
  return {
    since: statSync(since).mtime.toISOString(),
    changed: changed.length,
    naming: changed.filter((path) => names.some((name) => path.includes(name))),
  };
}

/** Processes whose command line or open working directory is in `root`. */
export function processesUsing(root: string): string[] {
  if (process.platform === "win32") return [];
  return execFileSync("ps", ["-axww", "-o", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter((line) => line.includes(root) && !line.includes("ps -axww"));
}
