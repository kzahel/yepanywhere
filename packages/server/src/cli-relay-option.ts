/**
 * How `--setup-remote-access` uses a relay: `--relay <url>` for one other than
 * the default, `--no-relay` for direct connections only.
 */
export type RelayOption =
  | { noRelay: boolean; relayUrl: string | undefined }
  | { error: string };

/** Remove the relay flags from `args` and resolve them. */
export function takeRelayOption(
  args: string[],
  setupRemoteAccess: boolean,
): RelayOption {
  const noRelayIndex = args.indexOf("--no-relay");
  const noRelay = noRelayIndex !== -1;
  if (noRelay) {
    if (!setupRemoteAccess)
      return { error: "--no-relay is only used with --setup-remote-access" };
    args.splice(noRelayIndex, 1);
  }

  // Without the setup command, --relay is reported as an unknown argument.
  const relayIndex = setupRemoteAccess ? args.indexOf("--relay") : -1;
  if (relayIndex === -1) return { noRelay, relayUrl: undefined };
  if (noRelay) return { error: "Give either --relay or --no-relay, not both" };
  const relayUrl = args[relayIndex + 1];
  if (!relayUrl || relayUrl.startsWith("-"))
    return { error: "--relay requires a URL value" };
  args.splice(relayIndex, 2);
  return { noRelay, relayUrl };
}
