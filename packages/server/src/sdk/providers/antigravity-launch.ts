import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { CliCandidate } from "../../services/CliInstallationService.js";

export function antigravityCandidatePaths(explicit?: string): string[] {
  if (explicit) return [explicit];
  const binary = process.platform === "win32" ? "agy.exe" : "agy";
  return (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => join(directory, binary));
}

/** An `agy` executable launched as its built-in ACP server, `agy acp`. */
export function describeAntigravityCandidate(path: string): CliCandidate {
  let command = path;
  let error: string | undefined;
  try {
    accessSync(path, constants.X_OK);
    command = realpathSync(path);
    if (
      !statSync(command).isFile() ||
      (process.platform === "win32" && !/\.exe$/i.test(command))
    )
      throw new Error("Not a native executable");
  } catch {
    error = "Selected executable is missing or not executable";
  }
  const args = ["acp"];
  if (process.env.CLOUD_CODE_URL && process.env.GEMINI_HOME) {
    // agy ACP otherwise looks under the OS home even when GEMINI_HOME is set.
    args.push("--gemini-dir", process.env.GEMINI_HOME);
  }
  return {
    path,
    source: "PATH / local",
    launch: { command, args },
    watchPaths: [],
    error,
  };
}
