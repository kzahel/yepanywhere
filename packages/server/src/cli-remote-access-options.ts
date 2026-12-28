/**
 * What `--setup-remote-access` sets up, from the command line's arguments. A
 * relay is the default one unless `--relay <url>` names another or
 * `--no-relay` asks for direct connections only.
 */
export interface RemoteAccessSetupArgs {
  username: string;
  password: string;
  noRelay: boolean;
  relayUrl: string | undefined;
}

/** Remove a flag and its value from `args`; null when it has no value. */
function takeValue(args: string[], flag: string): string | null | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("-")) return null;
  args.splice(index, 2);
  return value;
}

function takeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

/**
 * Remove the command and its options from `args`, in whatever order they were
 * given, and resolve them. `setup` is undefined without the command; what is
 * left in `args` is unknown to it.
 */
export function takeRemoteAccessSetup(
  args: string[],
  password: string | undefined,
): { setup: RemoteAccessSetupArgs | undefined } | { error: string } {
  if (!takeFlag(args, "--setup-remote-access")) {
    if (password !== undefined)
      return { error: "--password is only used with --setup-remote-access" };
    if (args.includes("--no-relay"))
      return { error: "--no-relay is only used with --setup-remote-access" };
    return { setup: undefined };
  }

  const noRelay = takeFlag(args, "--no-relay");
  if (noRelay && args.includes("--relay"))
    return { error: "Give either --relay or --no-relay, not both" };
  const relayUrl = takeValue(args, "--relay");
  if (relayUrl === null) return { error: "--relay requires a URL value" };
  const username = takeValue(args, "--username");
  if (username === null) return { error: "--username requires a value" };
  if (username === undefined)
    return { error: "--setup-remote-access requires --username" };
  if (!password)
    return {
      error:
        "--setup-remote-access requires --password <pass>, --password-file <path|->, or a bare --password with YEP_REMOTE_ACCESS_PASSWORD set",
    };
  return { setup: { username, password, noRelay, relayUrl } };
}
