import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { configureRemoteAccess, waitForRelayStatus } from "../fixtures.js";
import {
  startYaServerProcess,
  disposeYaServerProcess,
  restartYaServerProcess,
  terminateYaServerProcess,
  type YaServerProcess,
  type StartYaServerProcessOptions,
} from "./ya-server-process.js";

const scenarioPreload = new URL(
  "./multi-host-scenario-preload.ts",
  import.meta.url,
).href;

export interface MultiHostRelayTarget {
  displayName: string;
  expectedFixtureText: string;
  password: string;
  server: YaServerProcess;
  username: string;
}

export interface MultiHostRelayHarness {
  hosts: MultiHostRelayTarget[];
  projectId: string;
  projectPath: string;
  relayUrl: string;
  sessionId: string;
  formatOutput(): string;
  /** Stops one host's server; the relay and its peers keep running. */
  stopHost(host: MultiHostRelayTarget): Promise<void>;
  /** Restarts a stopped host on its port and waits for relay registration. */
  restartHost(host: MultiHostRelayTarget, cookie?: string): Promise<void>;
  /**
   * Sends `message` into the host's shared fixture session through its own
   * API. With `syntheticTurns`, prompt markers from `multi-host-scenarios.ts`
   * select an approval, streaming or plain reply turn.
   */
  startTurn(host: MultiHostRelayTarget, message: string): Promise<void>;
  stop(): Promise<void>;
  waitForWaitingHosts(): Promise<void>;
}

export interface StartMultiHostRelayHarnessOptions {
  profileNames?: readonly [string, string, string];
  serveBuiltClient?: boolean;
  env?: NodeJS.ProcessEnv;
  setupProfile?: StartYaServerProcessOptions["setupProfile"];
  relayUrl: string;
  testRoot: string;
  /** Server-owned `hostIdentity.icon` per host, in alpha/beta/gamma order. */
  hostIcons?: readonly (string | undefined)[];
  /** Serve turns from the mock provider's synthetic scenarios. */
  syntheticTurns?: boolean;
}

const PROFILE_NAMES = ["alpha", "beta", "gamma"] as const;

function formatServerOutput(host: MultiHostRelayTarget): string {
  const output = [...host.server.output.stderr, ...host.server.output.stdout]
    .join("")
    .trim();
  return output ? `[${host.displayName}]\n${output}` : "";
}

export async function startMultiHostRelayHarness(
  options: StartMultiHostRelayHarnessOptions,
): Promise<MultiHostRelayHarness> {
  const profiles = options.profileNames ?? PROFILE_NAMES;
  const runId = randomUUID().slice(0, 8);
  const projectPath = join(options.testRoot, "multi-host-collision-project");
  const projectId = Buffer.from(projectPath).toString("base64url");
  const sessionId = "multi-host-shared-session";
  const password = `multi-host-${runId}-password`;

  const startedAt = performance.now();
  const starts = await Promise.allSettled(
    profiles.map((profile) =>
      startYaServerProcess({
        label: `multi-host ${profile}`,
        setupProfile: options.setupProfile,
        tempPrefix: `ya-multi-host-${profile}-`,
        serveBuiltClient: options.serveBuiltClient,
        env: {
          ...options.env,
          ...(options.syntheticTurns && { USE_MOCK_SDK: "true" }),
        },
        serverPreload: options.syntheticTurns ? scenarioPreload : undefined,
        mockClaudeSession: {
          content: `${profile[0]?.toUpperCase()}${profile.slice(1)} previous message`,
          projectPath,
          sessionId,
        },
      }),
    ),
  );
  const startedServers = starts.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const failedStart = starts.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failedStart) {
    try {
      await disposeServers(startedServers);
    } catch (cleanup) {
      throw new AggregateError(
        [failedStart.reason, cleanup],
        "Multi-host startup and cleanup failed",
      );
    }
    throw failedStart.reason;
  }
  const serversReadyAt = performance.now();
  console.log(
    `[E2E] Multi-host relay servers ready in ${Math.round(serversReadyAt - startedAt)} ms`,
  );

  const hosts = startedServers.map((server, index) => {
    const profile = profiles[index];
    if (!profile) {
      throw new Error(`Missing profile name for server ${index}`);
    }
    return {
      displayName: profile.charAt(0).toUpperCase() + profile.slice(1),
      expectedFixtureText: `${profile.charAt(0).toUpperCase()}${profile.slice(1)} previous message`,
      password,
      server,
      username: `e2e-${profile}-${runId}`,
    };
  });

  try {
    await Promise.all(
      hosts.map((host, index) => {
        const icon = options.hostIcons?.[index];
        return icon ? setHostIcon(host.server.baseUrl, icon) : undefined;
      }),
    );
    await Promise.all(
      hosts.map((host) =>
        configureRemoteAccess(host.server.baseUrl, {
          username: host.username,
          password: host.password,
          relayUrl: options.relayUrl,
        }),
      ),
    );
    const configuredAt = performance.now();
    await Promise.all(
      hosts.map((host) =>
        waitForRelayStatus(host.server.baseUrl, "waiting", 15_000),
      ),
    );
    console.log(
      `[E2E] Multi-host relay configured in ${Math.round(configuredAt - serversReadyAt)} ms and registered in ${Math.round(performance.now() - configuredAt)} ms`,
    );
  } catch (error) {
    try {
      await disposeServers(hosts.map((host) => host.server));
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Multi-host configuration and cleanup failed",
      );
    }
    throw error;
  }

  let stopped = false;
  let stopping = false;
  // A restart replaces the host's registry record with its new child before
  // the restart returns. Teardown that disposed the old handle meanwhile
  // would drop that record and leave the replacement running, so it waits
  // for each restart to settle: a restart adopts its child as soon as it is
  // up, and one that fails disposes its own replacement.
  const restarts = new Set<Promise<unknown>>();
  return {
    hosts,
    projectId,
    projectPath,
    relayUrl: options.relayUrl,
    sessionId,
    formatOutput: () =>
      hosts.map(formatServerOutput).filter(Boolean).join("\n"),
    stopHost: (host) => terminateYaServerProcess(host.server),
    restartHost: async (host, cookie) => {
      if (stopping) throw new Error("Multi-host harness is stopping");
      const restart = restartYaServerProcess(host.server).then((server) => {
        host.server = server;
      });
      restarts.add(restart);
      try {
        await restart;
      } finally {
        restarts.delete(restart);
      }
      await waitForRelayStatus(host.server.baseUrl, "waiting", 15_000, cookie);
    },
    startTurn: (host, message) =>
      postJson(
        host.server.baseUrl,
        `/api/projects/${projectId}/sessions/${sessionId}/resume`,
        "POST",
        { message },
      ),
    stop: async () => {
      if (stopped) return;
      stopping = true;
      await Promise.allSettled(restarts);
      await disposeServers(hosts.map((host) => host.server));
      stopped = true;
    },
    waitForWaitingHosts: () =>
      Promise.all(
        hosts.map((host) =>
          waitForRelayStatus(host.server.baseUrl, "waiting", 15_000),
        ),
      ).then(() => undefined),
  };
}

async function postJson(
  baseUrl: string,
  path: string,
  method: "POST" | "PUT",
  body: unknown,
): Promise<void> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Yep-Anywhere": "true",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(
      `${method} ${path} failed: ${response.status} ${await response.text()}`,
    );
  }
}

/** Configures the marker through the server's own settings API. */
function setHostIcon(baseUrl: string, icon: string): Promise<void> {
  return postJson(baseUrl, "/api/settings", "PUT", {
    hostIdentity: { icon },
  });
}

/** The relay's `/health` or `/mux` endpoint beside its `/ws` URL. */
export function relaySiblingUrl(
  relayUrl: string,
  leaf: "health" | "mux",
): string {
  const url = new URL(relayUrl);
  if (leaf === "health") {
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  }
  url.pathname = url.pathname.replace(/\/ws$/, `/${leaf}`);
  return url.toString();
}

/**
 * Makes the page see a legacy relay: its health response omits
 * `client-mux-v1`, so clients fall back to one `/ws` socket per host.
 */
export async function withholdRelayMuxCapability(
  page: Page,
  relayUrl: string,
): Promise<void> {
  await page.route(relaySiblingUrl(relayUrl, "health"), async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ status: "ok", uptime: 1, waiting: 3, pairs: 0 }),
    });
  });
}

async function disposeServers(servers: YaServerProcess[]): Promise<void> {
  const results = await Promise.allSettled(servers.map(disposeYaServerProcess));
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length)
    throw new AggregateError(errors, "Multi-host cleanup failed");
}
