import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseNativeSessionId, toUrlProjectId } from "@yep-anywhere/shared";
import { resolveNativeSessionRef } from "../../sessions/SessionIdentityStore.js";
import { CodexAppServerClient } from "./codex-app-server-client.js";
import { handleForkServerRequest } from "./codex-helper-threads.js";
import { log } from "./codex-log.js";
import type { ThreadForkResponse } from "./codex-protocol/index.js";
import type { CodexProviderHost } from "./codex-provider-host.js";
import {
  createThreadForkParams,
  type CodexConfigSource,
} from "./codex-session-config.js";
import {
  mapPermissionModeToThreadPolicy,
  resolveCodexForkLastTurnId,
} from "./codex-thread-params.js";
import {
  assertProviderForkSource,
  type ProviderForkOptions,
  type ProviderForkResult,
} from "./types.js";

export async function forkCodexThread(
  host: CodexProviderHost,
  configSource: CodexConfigSource,
  options: ProviderForkOptions,
): Promise<ProviderForkResult> {
  assertProviderForkSource(options, host.name);
  const forkEnv = host.getCodexEnv();
  const sourceRoot = options.nativeSource?.native.storageScope;
  if (sourceRoot) {
    const launchRoot =
      options.sessionSandbox?.transcriptDir ??
      join(forkEnv.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
    if ((await realpath(launchRoot).catch(() => undefined)) !== sourceRoot)
      throw new Error(
        "Codex copy source is outside the launch transcript store; scoped resume is not qualified",
      );
  }
  if (options.boundary && options.boundary.kind !== "turn") {
    throw new Error("Codex fork requires a turn boundary");
  }
  if (
    host.name === "codex" &&
    (options.launchSettings?.effort === "max" ||
      options.launchSettings?.thinking?.type === "disabled")
  ) {
    await host.getAvailableModels();
  }
  const codexCommand = await host.resolveCodexCommand();
  const appServer = new CodexAppServerClient(
    codexCommand,
    options.cwd,
    forkEnv,
    undefined,
    options.sessionSandbox,
    host.appServerArgs,
    host.appServerSecrets,
  );
  appServer.setServerRequestHandler((request) =>
    handleForkServerRequest(request),
  );

  try {
    await appServer.connect();
    const experimentalApiEnabled = await host.initializeAppServer(appServer);
    appServer.notify("initialized");

    const lastTurnId =
      options.boundary?.kind === "turn"
        ? options.boundary.turnId
        : options.upToMessageId
          ? await resolveCodexForkLastTurnId(
              appServer,
              options.nativeSessionId,
              options.upToMessageId,
            )
          : undefined;
    const policy = mapPermissionModeToThreadPolicy(
      options.launchSettings?.permissionMode,
    );
    const fork = await appServer.request<ThreadForkResponse>(
      "thread/fork",
      createThreadForkParams(
        configSource,
        { ...options, lastTurnId },
        policy,
        experimentalApiEnabled,
      ),
    );
    const forkSessionId = fork.thread?.id;
    if (!forkSessionId) {
      throw new Error("Codex thread/fork did not return a thread id");
    }

    log.info(
      {
        sourceNativeSessionId: options.nativeSessionId,
        nativeForkSessionId: forkSessionId,
        lastTurnId: lastTurnId ?? null,
        upToMessageId: options.upToMessageId ?? null,
      },
      "Forked Codex app-server thread",
    );
    return {
      nativeSessionId: parseNativeSessionId(forkSessionId),
      ...(options.nativeSource || options.sessionSandbox
        ? {
            native: await resolveNativeSessionRef(
              host.name,
              options.sessionSandbox?.transcriptDir ??
                join(
                  forkEnv.CODEX_HOME ?? join(homedir(), ".codex"),
                  "sessions",
                ),
              parseNativeSessionId(forkSessionId),
            ),
            transcriptProjectId: toUrlProjectId(fork.thread.cwd ?? options.cwd),
          }
        : {}),
      ...(fork.thread.path ? { filePath: fork.thread.path } : {}),
    };
  } finally {
    await appServer.close();
  }
}
