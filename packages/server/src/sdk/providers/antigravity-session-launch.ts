import { resolve } from "node:path";
import { readAntigravityMetadata } from "../../sessions/antigravity-metadata.js";
import { EMPTY_ANTIGRAVITY_LOG } from "./antigravity-live-projection.js";
import { nativeStorageScope } from "./native-storage-scope.js";
import { ownAntigravitySession } from "./antigravity-owners.js";
import {
  resumeAntigravitySession,
  validateAntigravityResumeSource,
} from "./antigravity-resume.js";
import { prepareAntigravityRoutedProfile } from "./antigravity-routed-profile.js";
import {
  antigravityRoutedHomeDir,
  antigravityRuntimeStoreDir,
  buildAntigravityRoutedLaunch,
  explicitAntigravitySessionsDir,
  type AntigravityRuntime,
  type findAntigravityRuntime,
  pinAntigravityLaunchToScope,
} from "./antigravity-runtime.js";
import {
  startRouterLoopbackProxy,
  type RouterLoopbackProxy,
} from "./router-loopback-proxy.js";
import { agentApiEnvironmentFor, type StartSessionOptions } from "./types.js";

type AntigravityCommand = NonNullable<
  Awaited<ReturnType<typeof findAntigravityRuntime>>
>;

/** What a session holds until it ends, even when its launch fails partway. */
export interface AntigravityHeld {
  owner?: ReturnType<typeof ownAntigravitySession>;
  bridge?: RouterLoopbackProxy;
}

export interface AntigravityLaunch {
  namespace: { family: "antigravity"; storageScope: string };
  args: string[];
  env?: Record<string, string | undefined>;
}

/**
 * Binds a launch to the physical store it will open. A resumed session is
 * owned before `agy` starts, so every write it makes is YA's own.
 */
export async function prepareAntigravityLaunch(
  command: AntigravityCommand,
  options: StartSessionOptions,
  held: AntigravityHeld,
): Promise<AntigravityLaunch> {
  const { namespace, pinned } = options.routerLaunch
    ? await prepareRoutedLaunch(command, options, options.routerLaunch, held)
    : await prepareDirectLaunch(command, options, held);
  if (!pinned) {
    throw new Error(
      "Antigravity continuation requires its original native store and project",
    );
  }
  return { namespace, args: pinned.args, env: pinned.env };
}

async function prepareRoutedLaunch(
  command: AntigravityCommand,
  options: StartSessionOptions,
  routerLaunch: NonNullable<StartSessionOptions["routerLaunch"]>,
  held: AntigravityHeld,
) {
  const profileDir = routerLaunch.profileDir ?? antigravityRoutedHomeDir();
  if (!profileDir) {
    throw new Error("Antigravity routed profile directory is unavailable");
  }
  const prepared = prepareAntigravityRoutedProfile(profileDir);
  const namespace = await resumableNamespace(
    options,
    resolve(prepared.profileDir, "antigravity-cli", "conversations"),
    held,
  );
  // agy sends its profile login to Google as well as to this endpoint,
  // so it gets the profile's stand-in and the proxy holds the token.
  const bridge = await startRouterLoopbackProxy({
    baseUrl: routerLaunch.baseUrl,
    token: routerLaunch.token,
    localToken: prepared.marker,
  });
  held.bridge = bridge;
  const pinned = buildAntigravityRoutedLaunch(
    command,
    namespace.storageScope,
    bridge.endpoint,
    agentApiEnvironmentFor(options),
  );
  return { namespace, pinned };
}

async function prepareDirectLaunch(
  command: AntigravityCommand,
  options: StartSessionOptions,
  held: AntigravityHeld,
) {
  // Derive the live storage scope from the exact launch command
  // used to spawn ACP, and revalidate the resume source against it before
  // acquiring ownership or launching ACP.
  const namespace = await resumableNamespace(
    options,
    explicitAntigravitySessionsDir() ?? antigravityRuntimeStoreDir(command),
    held,
  );
  // Pin the concrete profile path passed to ACP to the verified physical
  // storage scope so a mutable symlink (including below the profile root)
  // cannot redirect ACP at spawn time. Reject if pinning is impossible.
  const pinned = pinAntigravityLaunchToScope(
    command,
    namespace.storageScope,
    agentApiEnvironmentFor(options),
  );
  return { namespace, pinned };
}

/** The store's verified scope, holding the resumed session it contains. */
async function resumableNamespace(
  options: StartSessionOptions,
  storeDir: string,
  held: AntigravityHeld,
): Promise<AntigravityLaunch["namespace"]> {
  const namespace = {
    family: "antigravity" as const,
    storageScope: await nativeStorageScope(storeDir),
  };
  await validateAntigravityResumeSource(options, namespace);
  if (options.resumeSessionId)
    held.owner = ownAntigravitySession(
      namespace.storageScope,
      options.resumeSessionId,
      options.nativeOwnerHost,
    );
  return namespace;
}

/**
 * Opens the new or resumed native session; null when `signal` aborted before
 * a resume was sent. A new session's log is empty.
 */
export async function openAntigravitySession(
  runtime: AntigravityRuntime,
  storageScope: string,
  options: StartSessionOptions,
  signal: AbortSignal,
): ReturnType<typeof resumeAntigravitySession> {
  const params = {
    cwd: options.cwd,
    mcpServers: [] as [],
    ...(options.agentApiInstructions
      ? {
          _meta: {
            antigravity: {
              systemPrompt: { append: options.agentApiInstructions },
            },
          },
        }
      : {}),
  };
  const sessionId = options.resumeSessionId;
  if (!sessionId)
    return {
      setup: await runtime.openSession("session/new", params),
      boundary: EMPTY_ANTIGRAVITY_LOG,
    };
  return resumeAntigravitySession({
    runtime,
    scope: storageScope,
    params: { ...params, sessionId },
    // An unreadable summaries index counts as prompted.
    neverPrompted: async () =>
      (await readAntigravityMetadata(storageScope, sessionId).catch(() => null))
        ?.stepCount === 0,
    authorize: () => !signal.aborted,
  });
}
