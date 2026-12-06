import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 as windowsPath } from "node:path";
import { cliProcessLaunch } from "../../utils/cliProcessLaunch.js";
import { parseCommandLookupOutput } from "../cli-detection.js";

/**
 * Pick a usable OpenCode binary out of `which` / `where` output.
 *
 * Windows `where` prints one line per PATHEXT match, so the raw stdout routinely
 * holds several paths and trimming it whole yields a string that is not a path at
 * all. Split first, then prefer a directly executable file. Model discovery
 * and `opencode serve` can both use a Windows batch shim if no executable
 * exists. The extensionless npm shell script cannot run on Windows.
 */
export function selectOpenCodeBinary(
  stdout: string,
  platform: NodeJS.Platform = process.platform,
  fileExists: (path: string) => boolean = existsSync,
): string | null {
  const hits = parseCommandLookupOutput(stdout).filter((line) =>
    fileExists(line),
  );

  if (platform !== "win32") {
    return hits[0] ?? null;
  }

  const directExe = hits.find((hit) => hit.toLowerCase().endsWith(".exe"));
  if (directExe) {
    return directExe;
  }

  // `npm i -g opencode-ai` drops `opencode` and `opencode.cmd` shims beside the
  // global node_modules; the executable itself is opencode-ai/bin/opencode.exe.
  // Resolve with the win32 path rules explicitly so the lookup behaves the same
  // when these strings are exercised from a posix test host.
  for (const hit of hits) {
    const packaged = windowsPath.join(
      hit,
      "..",
      "node_modules",
      "opencode-ai",
      "bin",
      "opencode.exe",
    );
    if (fileExists(packaged)) {
      return packaged;
    }
  }

  return hits.find((hit) => /\.(?:cmd|bat)$/i.test(hit)) ?? null;
}

export function execOpenCodeModels(
  command: string,
  verbose: boolean,
): Promise<string> {
  const args = verbose ? ["models", "--verbose"] : ["models"];
  const launch = cliProcessLaunch(command, args, process.env);
  return new Promise((resolve, reject) => {
    execFile(
      launch.command,
      launch.args,
      {
        encoding: "utf8",
        timeout: verbose ? 15_000 : 10_000,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
