import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
  type SpawnOptionsWithStdioTuple,
  spawn,
} from "node:child_process";
import { win32 } from "node:path";

const commandMeta = /([()[\]%!^"`<>&|;, *?])/g;

function commandArgument(value: string): string {
  let quoted = '"';
  let slashes = 0;
  for (const character of value) {
    if (character === "\\") {
      slashes++;
      continue;
    }
    quoted +=
      "\\".repeat(character === '"' ? slashes * 2 + 1 : slashes) + character;
    slashes = 0;
  }
  quoted += "\\".repeat(slashes * 2) + '"';
  // cmd parses the launch line and the shim parses its forwarding line (%*).
  return quoted.replace(commandMeta, "^$1").replace(commandMeta, "^$1");
}

/** Explicit cmd invocation keeps npm shims usable without Node's shell+argv path. */
export function cliProcessLaunch(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  platform = process.platform,
) {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command))
    return { command, args, windowsVerbatimArguments: false };
  if ([command, ...args].some((value) => /[\r\n]/.test(value)))
    throw new Error("Windows batch shims cannot receive multiline arguments");
  const escaped = win32.normalize(command).replace(commandMeta, "^$1");
  const line = [escaped, ...args.map(commandArgument)].join(" ");
  return {
    command: env.COMSPEC ?? env.ComSpec ?? "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

export function spawnCliProcess(
  command: string,
  args: string[],
  options: SpawnOptionsWithStdioTuple<"pipe", "pipe", "pipe">,
): ChildProcessWithoutNullStreams;
export function spawnCliProcess(
  command: string,
  args: string[],
  options: SpawnOptions,
): ChildProcess;
export function spawnCliProcess(
  command: string,
  args: string[],
  options: SpawnOptions,
): ChildProcess {
  const launch = cliProcessLaunch(command, args, options.env ?? process.env);
  return spawn(launch.command, launch.args, {
    ...options,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
}
