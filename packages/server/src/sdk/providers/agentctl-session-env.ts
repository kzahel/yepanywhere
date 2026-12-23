import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quoteShellWord } from "../../utils/posixShell.js";
import { VHOST_ENV_NAMES } from "../../artifacts/vhosts.js";
import type { SessionSandboxRuntime } from "../../session-sandbox.js";
import type { StartSessionOptions } from "./types.js";

const AGENTCTL_SESSION_ID_ENV = "AGENTCTL_SESSION_ID";
const ORIGINAL_BASH_ENV_ENV = "YEP_ORIGINAL_BASH_ENV";
/**
 * Every value YA publishes to agent tool shells, by how far it may travel.
 *
 * - `session`: valid for one session id. It crosses the provider-host boundary
 *   only with the publication of that id, never in launch options, and every
 *   launch clears inherited values. An inherited `AGENTCTL_SESSION_ID` makes
 *   agentctl confidently edit a live peer's state; an inherited wake pair
 *   sends this session's results to another one. None is safer than foreign.
 * - `server`: the same for every session on this server, so it may also travel
 *   in launch options, before a new session's id is known.
 *
 * Names are listed rather than matched by an `AGENT_*` prefix: a prefix would
 * forward a newly added credential at whatever scope the boundary assumed.
 * Operator-configured vhost names are the one dynamic addition.
 */
const AGENT_ENV_SCOPES = {
  AGENTCTL_SESSION_ID: "session",
  AGENT_SESSION_WAKE_URL: "session",
  AGENT_SESSION_WAKE_TOKEN: "session",
  YEP_SESSION_WAKE_URL: "session",
  YEP_SESSION_WAKE_TOKEN: "session",
  AGENT_SERVER_URL: "server",
  AGENT_ARTIFACT_VIEWER_ORIGIN: "server",
  YEP_BROWSER_DEBUG_AGENT_URL: "server",
  YEP_BROWSER_DEBUG_CALLER_TOKEN: "server",
} as const satisfies Record<string, "session" | "server">;

const SESSION_CHILD_ENV_NAMES = Object.keys(AGENT_ENV_SCOPES);
const namesInScope = (scope: "session" | "server") =>
  Object.entries(AGENT_ENV_SCOPES)
    .filter(([, value]) => value === scope)
    .map(([name]) => name);
const STATIC_AGENT_ENV_NAMES = namesInScope("server");
const PER_SESSION_AGENT_ENV_NAMES = new Set(namesInScope("session"));

/** Canonical pair first; the `YEP_` pair is for older out-of-repo readers. */
const WAKE_ENV_PAIRS = [
  ["AGENT_SESSION_WAKE_URL", "AGENT_SESSION_WAKE_TOKEN"],
  ["YEP_SESSION_WAKE_URL", "YEP_SESSION_WAKE_TOKEN"],
] as const;

export interface AgentctlSessionEnvBridge {
  /** Host directory holding this launch's bridge files. */
  readonly directory: string;
  /** `BASH_ENV` value, as the launched provider's shells see it. */
  readonly bashEnvPath: string;
  extendEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  publishSessionId(
    sessionId: string,
    browserDebugEnvironment?: Record<string, string>,
  ): void;
  cleanup(): void;
}

export function pickStaticAgentEnvironment(
  environment: Record<string, string> | NodeJS.ProcessEnv | undefined,
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of STATIC_AGENT_ENV_NAMES) {
    const value = environment?.[name];
    if (typeof value === "string" && value) picked[name] = value;
  }
  const configuredNames = environment?.[VHOST_ENV_NAMES];
  if (!configuredNames) return picked;
  const names: unknown = JSON.parse(configuredNames);
  if (
    !Array.isArray(names) ||
    names.some(
      (name) => typeof name !== "string" || !/^[A-Z_][A-Z0-9_]*$/u.test(name),
    )
  ) {
    throw new Error("Invalid configured vhost environment names");
  }
  const forwardedNames: string[] = [];
  for (const name of names) {
    const value = environment?.[name];
    if (typeof value !== "string" || !value) continue;
    if (PER_SESSION_AGENT_ENV_NAMES.has(name)) continue;
    if (name in picked) continue;
    picked[name] = value;
    forwardedNames.push(name);
  }
  if (forwardedNames.length)
    picked[VHOST_ENV_NAMES] = JSON.stringify(forwardedNames);
  return picked;
}

/**
 * One session's wake pairs. A URL without its token (or the reverse) cannot
 * wake anything, so an incomplete pair is dropped whole.
 */
export function pickSessionWakeEnvironment(
  environment: Record<string, string> | undefined,
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [urlName, tokenName] of WAKE_ENV_PAIRS) {
    const url = environment?.[urlName];
    const token = environment?.[tokenName];
    if (url && token)
      Object.assign(picked, { [urlName]: url, [tokenName]: token });
  }
  return picked;
}

/**
 * What may accompany the publication of one known session id: the static
 * names plus that session's own wake pair. Launch options must keep using
 * `pickStaticAgentEnvironment`, because the id may still be unknown there.
 */
export function pickSessionAgentEnvironment(
  environment: Record<string, string> | undefined,
): Record<string, string> {
  return {
    ...pickStaticAgentEnvironment(environment),
    ...pickSessionWakeEnvironment(environment),
  };
}

/** Server-scoped values for launch options, where the id may be unknown. */
export function launchAgentEnvironment(
  options: StartSessionOptions,
): Record<string, string> {
  return pickStaticAgentEnvironment(
    options.getSessionChildEnv?.(
      options.creationRuntime?.identity.sessionId ??
        options.publicSessionId ??
        options.resumeSessionId ??
        "",
      options.executor,
    ),
  );
}

/**
 * Provider-host RPC arguments that publish one session id. A new session's id
 * is first known at publication, so its own wake pair is computed here unless
 * the caller supplies an environment.
 */
export function sessionPublicationArgs(
  sessionId: string,
  options: Pick<StartSessionOptions, "getSessionChildEnv" | "executor">,
  environment = options.getSessionChildEnv?.(sessionId, options.executor),
): [string] | [string, Record<string, string>] {
  return environment === undefined
    ? [sessionId]
    : [sessionId, pickSessionAgentEnvironment(environment)];
}

export interface AgentctlSessionEnvBridgeOptions {
  /**
   * Where the launched provider's shells see the bridge directory, when that
   * differs from the host path. Paths written into the bridge and returned as
   * `bashEnvPath` use it; the server keeps writing through the host path.
   */
  visibleDirectory?: string;
}

export function createAgentctlSessionEnvBridge(
  initialSessionId?: string,
  getSessionEnv?: (sessionId: string) => Record<string, string>,
  options: AgentctlSessionEnvBridgeOptions = {},
): AgentctlSessionEnvBridge {
  const dir = mkdtempSync(join(tmpdir(), "ya-agentctl-session-"));
  const hostBashEnvPath = join(dir, "bash-env.sh");
  const visibleDirectory = options.visibleDirectory ?? dir;
  const bashEnvPath = join(visibleDirectory, "bash-env.sh");
  const sessionEnvPath = join(visibleDirectory, "agentctl-session.env");

  const writeBashEnv = (environment: NodeJS.ProcessEnv) =>
    writeFileSync(
      hostBashEnvPath,
      [
        "# yep-anywhere agentctl session bridge",
        // Capture the original file at launch. A shared environment variable
        // would point an outer bridge back at itself in a nested YA launch.
        ...(environment.BASH_ENV
          ? [
              `if [ -r ${quoteShellWord(environment.BASH_ENV)} ]; then`,
              `  . ${quoteShellWord(environment.BASH_ENV)}`,
              "fi",
            ]
          : []),
        // An inherited startup file can restore an outer YA capability after
        // child filtering. Reassert only this launch's self grant, even before
        // the canonical session-id file exists.
        ...["AGENT_YA_API_URL", "AGENT_YA_API_TOKEN"].map((name) =>
          environment[name]
            ? `export ${name}=${quoteShellWord(environment[name])}`
            : `unset ${name}`,
        ),
        // The canonical session-id file is the only sanctioned source of
        // session-scoped values. Clear inherited ones first, including any the
        // captured startup file just restored from an outer YA launch, so a
        // shell that starts before the provider reports an id has none.
        `unset ${[...PER_SESSION_AGENT_ENV_NAMES].join(" ")}`,
        `if [ -r ${quoteShellWord(sessionEnvPath)} ]; then`,
        `  . ${quoteShellWord(sessionEnvPath)}`,
        "fi",
        "",
      ].join("\n"),
      { encoding: "utf-8", mode: 0o600 },
    );

  writeBashEnv({});

  const publishSessionId = (
    sessionId: string,
    browserDebugEnvironment?: Record<string, string>,
  ): void => {
    const tempPath = join(dir, "agentctl-session.env.tmp");
    const sessionEnv = {
      [AGENTCTL_SESSION_ID_ENV]: sessionId,
      ...getSessionEnv?.(sessionId),
      ...pickSessionAgentEnvironment(browserDebugEnvironment),
    };
    writeFileSync(
      tempPath,
      [
        ...Object.entries(sessionEnv).flatMap(([name, value]) => {
          if (!/^[A-Z_][A-Z0-9_]*$/u.test(name)) {
            throw new Error(`Invalid child environment variable name: ${name}`);
          }
          return [`${name}=${quoteShellWord(value)}`, `export ${name}`];
        }),
        "",
      ].join("\n"),
      { encoding: "utf-8", mode: 0o600 },
    );
    renameSync(tempPath, join(dir, "agentctl-session.env"));
  };

  if (initialSessionId) {
    publishSessionId(initialSessionId);
  }

  return {
    directory: dir,
    bashEnvPath,
    extendEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
      writeBashEnv(env);
      const extended: NodeJS.ProcessEnv = {
        ...env,
        ...(env.BASH_ENV
          ? { [ORIGINAL_BASH_ENV_ENV]: env.BASH_ENV }
          : undefined),
        BASH_ENV: bashEnvPath,
      };
      for (const name of SESSION_CHILD_ENV_NAMES) delete extended[name];
      return extended;
    },
    publishSessionId,
    cleanup(): void {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Create one provider launch's bridge. A YA session sandbox replaces `/tmp`,
 * hiding the host temp directory the bridge lives in, so a sandboxed launch
 * also gets a runtime that mounts this bridge directory, and no other,
 * read-only at the sandbox's bridge path. Spawn through the returned runtime.
 */
export function createLaunchAgentctlSessionEnvBridge(options: {
  initialSessionId?: string;
  getSessionEnv?: (sessionId: string) => Record<string, string>;
  sessionSandbox?: SessionSandboxRuntime;
}): {
  bridge: AgentctlSessionEnvBridge;
  sessionSandbox?: SessionSandboxRuntime;
} {
  const bridge = createAgentctlSessionEnvBridge(
    options.initialSessionId,
    options.getSessionEnv,
    { visibleDirectory: options.sessionSandbox?.sessionEnvBridgeDirectory },
  );
  if (!options.sessionSandbox) return { bridge };
  try {
    return {
      bridge,
      sessionSandbox: options.sessionSandbox.withSessionEnvBridge(
        bridge.directory,
      ),
    };
  } catch (error) {
    bridge.cleanup();
    throw error;
  }
}

/**
 * Install the Bash bridge path onto a child overlay or the worker process
 * environment without stripping session-scoped values from `target` itself.
 * `extendEnv` still drops those names from the object it returns so a full
 * spawn env cannot leak a stale wake/debug pair; this helper only copies the
 * bridge path and an already-known resume id.
 */
export function copyAgentctlBashEnvInto(
  target: NodeJS.ProcessEnv | Record<string, string>,
  bridge: AgentctlSessionEnvBridge,
  options?: { sessionId?: string; baseEnv?: NodeJS.ProcessEnv },
): void {
  const bridged = bridge.extendEnv({
    ...(options?.baseEnv ?? process.env),
    ...target,
  });
  if (typeof bridged.BASH_ENV === "string" && bridged.BASH_ENV) {
    target.BASH_ENV = bridged.BASH_ENV;
  }
  if (
    typeof bridged.YEP_ORIGINAL_BASH_ENV === "string" &&
    bridged.YEP_ORIGINAL_BASH_ENV
  ) {
    target.YEP_ORIGINAL_BASH_ENV = bridged.YEP_ORIGINAL_BASH_ENV;
  } else {
    delete target.YEP_ORIGINAL_BASH_ENV;
  }
  if (options?.sessionId) {
    // Publish as well as copy: the bridge file clears an inherited id before
    // sourcing its own, so a Bash tool shell learns the id from the file, and
    // an id only ever set on the spawn overlay would be cleared and not
    // restored. The overlay copy still covers shells that never source
    // BASH_ENV (codex's sandbox can strip it).
    bridge.publishSessionId(options.sessionId);
    target.AGENTCTL_SESSION_ID = options.sessionId;
  } else {
    // Without a known id, leave none: `target` is often the worker's own
    // `process.env`, which can carry the id of the session that started the
    // server. See SESSION_CHILD_ENV_NAMES.
    delete target.AGENTCTL_SESSION_ID;
  }
}
