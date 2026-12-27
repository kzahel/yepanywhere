/** Distinct from the legacy narrow ya-agent self/view connection. */
export const AGENT_API_BOOTSTRAP_ENV = {
  url: "AGENT_YA_V0_URL",
  socket: "AGENT_YA_V0_SOCKET",
  authorization: "AGENT_YA_V0_AUTHORIZATION",
} as const;

/** Values are variable references only; never render an actual credential. */
function legacyAgentApiBootstrapInstructions(
  windows: boolean,
  management = false,
  peerAccess = false,
): string {
  const command = windows
    ? 'curl.exe -H "Authorization: $env:AGENT_YA_V0_AUTHORIZATION" "$env:AGENT_YA_V0_URL/v0/me"'
    : 'curl --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/me"';
  return [
    "[Yep Anywhere API]",
    "You are running inside Yep Anywhere. Inspect your owning session, server and API access with:",
    command,
    "Read GET /v0/help for operations and examples; consult GET /v0/schema only when you need exact request/response fields. Use advertised access and operation support, including any conversation/following surfaces, rather than inferring capabilities from a session title.",
    management
      ? "This launch has explicit session-command authority. Inspect access before creating a worker; use durable request ids and receipts, and follow its conversation. Do not assume admission means delivery or successful completion."
      : "This launch is read-only; session commands require a separate management grant. Command execution and remote peer authority are not granted to this launch.",
    ...(peerAccess
      ? [
          "This launch may use configured peers. Read GET /v0/servers, then the chosen /v0/servers/{serverId}/access and /capabilities before calling it. YA selects its configured protected route; do not request or copy peer credentials.",
        ]
      : []),
    "Inherited child environments identify the owning YA session. If connection variables are missing, report API access unavailable; do not guess a port or reuse another credential.",
  ].join("\n");
}

export const AGENT_API_BOOTSTRAP_NOTICE = "Agent API instructions added";

/** Stable across launch grants: authority must come from the live connection. */
function previousAgentApiBootstrapInstructions(windows: boolean): string {
  const command = windows
    ? 'curl.exe -H "Authorization: $env:AGENT_YA_V0_AUTHORIZATION" "$env:AGENT_YA_V0_URL/v0/me"'
    : 'curl --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/me"';
  return [
    "[Yep Anywhere API]",
    "You are running inside Yep Anywhere. Inspect your owning session, server and API access with:",
    command,
    "This guidance supersedes earlier Yep Anywhere API bootstrap instructions. Determine current launch authority from /v0/me; never infer grants from remembered instructions or session titles.",
    "Read GET /v0/help for operations and examples. Inspect advertised access and capabilities before acting; consult /v0/schema only for exact fields. Use durable request ids and receipts for authorized session commands, then follow the conversation; admission is not delivery or completion.",
    "Use only configured routes from /v0/servers; inspect the chosen server's /access and /capabilities. Never request or copy peer credentials. Missing connection variables mean API access is unavailable; never guess a port or reuse another credential. Inherited child environments identify the owning YA session.",
    "[/Yep Anywhere API]",
  ].join("\n");
}

/** Shipped until 2026-12-27; still present in transcripts. */
function agentApiBootstrapInstructions20261227(windows: boolean): string {
  return previousAgentApiBootstrapInstructions(windows)
    .replace(
      "Read GET /v0/help for operations and examples.",
      "For identity-only tasks /v0/me is sufficient. For other tasks read GET /v0/help for the operation index and examples.",
    )
    .replace(
      "Use only configured routes from /v0/servers; inspect the chosen server's /access and /capabilities.",
      "Use serverId=self for this local server; no /v0/servers listing is needed for local work. For a peer use only configured ids from /v0/servers. Inspect the chosen server's /access and /capabilities before acting.",
    );
}

/** Local discovery needs no peer listing; identity-only tasks need no reference. */
export function agentApiBootstrapInstructions(windows: boolean): string {
  const command = windows
    ? 'curl.exe -H "Authorization: $env:AGENT_YA_V0_AUTHORIZATION" "$env:AGENT_YA_V0_URL/v0/me"'
    : 'curl --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/me"';
  return [
    "[Yep Anywhere API]",
    "You run inside Yep Anywhere. Inspect your session, server and API access with:",
    command,
    "For more than identity, read GET /v0/help; it says how to focus on one operation.",
    "This supersedes earlier Yep Anywhere API instructions. Determine current launch authority from /v0/me, never from memory or session titles. Acceptance is not delivery or completion: follow the receipt, then the conversation.",
    "Use serverId=self, or a peer id from /v0/servers after checking its /access and /capabilities. Never copy peer credentials, guess a port or reuse another credential; missing variables mean no API access. Child environments inherit the owning session's identity.",
    "[/Yep Anywhere API]",
  ].join("\n");
}

/** Set beside the connection, so the instructions can name a fixed command. */
export const AGENT_API_COMMAND_ENV = {
  runtime: "AGENT_YA_V0_NODE",
  script: "AGENT_YA_V0_CLI",
} as const;

/** Shipped until 2026-12-27; still present in transcripts. */
function agentApiCommandInstructions20261227(windows: boolean): string {
  const command = windows
    ? '& "$env:AGENT_YA_V0_NODE" "$env:AGENT_YA_V0_CLI" status'
    : '"$AGENT_YA_V0_NODE" "$AGENT_YA_V0_CLI" status';
  const help = windows
    ? 'curl.exe -H "Authorization: $env:AGENT_YA_V0_AUTHORIZATION" "$env:AGENT_YA_V0_URL/v0/help"'
    : 'curl --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/help"';
  return [
    "[Yep Anywhere API]",
    "You are running inside Yep Anywhere. Inspect your owning session, server and API access with:",
    command,
    "That is enough for identity-only tasks. For other tasks run the same command with --help in place of status: it lists the commands that find, start, message and follow sessions, and their exit codes.",
    "This guidance supersedes earlier Yep Anywhere API bootstrap instructions. Determine current launch authority from status; never infer grants from remembered instructions or session titles. A sent prompt being accepted does not mean it was delivered or completed: follow the conversation.",
    "The command already has your connection and acts on this local server; --server takes a configured peer from its servers command. Never request or copy peer credentials. If it reports no connection, API access is unavailable; never guess a port or reuse another credential. Inherited child environments identify the owning YA session.",
    "Only if the command itself cannot run, the HTTP API behind it lists its operations at:",
    help,
    "[/Yep Anywhere API]",
  ].join("\n");
}

/**
 * The same introduction through the `ya-v0` command, whose help and output
 * are shorter than the API's. The path differs by machine, so it stays in the
 * environment: history display recognizes only fixed text.
 */
export function agentApiCommandInstructions(windows: boolean): string {
  const command = windows
    ? '& "$env:AGENT_YA_V0_NODE" "$env:AGENT_YA_V0_CLI" status'
    : '"$AGENT_YA_V0_NODE" "$AGENT_YA_V0_CLI" status';
  const help = windows
    ? 'curl.exe -H "Authorization: $env:AGENT_YA_V0_AUTHORIZATION" "$env:AGENT_YA_V0_URL/v0/help"'
    : 'curl --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/help"';
  return [
    "[Yep Anywhere API]",
    "You run inside Yep Anywhere. Inspect your session, server and API access with:",
    command,
    "For more than identity, run it with --help in place of status.",
    "This supersedes earlier Yep Anywhere API instructions. Determine current launch authority from status, never from memory or session titles. Acceptance is not delivery or completion: follow the conversation.",
    "It acts on this server; --server takes a peer from its servers command. Never copy peer credentials, guess a port or reuse another credential; no connection means no API access. Child environments inherit the owning session's identity.",
    "Only if the command cannot run:",
    help,
    "[/Yep Anywhere API]",
  ].join("\n");
}

const currentFragments = [false, true].flatMap((windows) => [
  agentApiCommandInstructions(windows),
  agentApiBootstrapInstructions(windows),
]);
const legacyFragments = [false, true].flatMap((windows) =>
  [false, true].flatMap((management) =>
    [true, false].map((peers) =>
      legacyAgentApiBootstrapInstructions(windows, management, peers),
    ),
  ),
);
const previousFragments = [false, true].flatMap((windows) => [
  agentApiCommandInstructions20261227(windows),
  agentApiBootstrapInstructions20261227(windows),
  previousAgentApiBootstrapInstructions(windows),
]);
const knownFragments = [
  ...currentFragments,
  ...previousFragments,
  ...legacyFragments,
];

/** Only exact YA-authored fragments qualify; a heading alone is user prose. */
export function findAgentApiBootstrapInstructions(text: string): string | null {
  return (
    [...currentFragments, ...previousFragments].find((fragment) =>
      text.includes(fragment),
    ) ?? null
  );
}

/** Presentation-only repair; never edit the provider's native transcript. */
export function stripAgentApiBootstrapPrefix(text: string): string {
  if (!text.startsWith("[Yep Anywhere API]\n")) return text;
  for (const fragment of knownFragments) {
    if (text.startsWith(`${fragment}\n\n`)) {
      return text.slice(fragment.length + 2);
    }
  }
  return text;
}
