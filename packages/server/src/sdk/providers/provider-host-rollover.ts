import { spawn } from "node:child_process";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { getLogger } from "../../logging/logger.js";
import { getModuleEnv } from "../../yaModuleEnv.js";
import type { ServerSettingsService } from "../../services/ServerSettingsService.js";
import {
  getProviderHostPoolState,
  HiddenRuntimeOwnershipError,
  isDiscoveryUncertain,
  MAX_CONCURRENT_PROVIDER_HOSTS,
  poolEpoch,
  readHostStatus,
  registerHost,
  registeredHosts,
  requestHostOn,
  selectActiveHost,
  setAutoRollover,
  setDiscoveryUncertain,
  setRolloverReason,
  setUncertainRecovery,
  verifyCrossHostLaunchOwnership,
  type HostDescriptor,
  type HostStatus,
  type ProviderHostHandle,
  type RuntimeHostEnvironment,
} from "./provider-host-pool.js";

interface Paths {
  runtimeDir: string;
  controlSocketPath: string;
  descriptorPath: string;
  tokenPath: string;
  lockPath: string;
  recoveryLockPath: string;
  receiptPath: string;
}
interface Source {
  entrySha256: string;
  dependencySha256: string;
}
interface Discovery {
  rollingProviderSlots(dir: string): Paths[];
  resolveRollingSlotPaths(dir: string, name: string): Paths;
  readProviderHostDescriptor(paths: Partial<Paths>): HostDescriptor;
  inspectRollingProviderHost(
    paths: Paths,
    options: { expectedProjectRoot: string; timeoutMs?: number },
  ): Promise<
    | {
        state: "available";
        descriptor: HostDescriptor;
        status: HostStatus;
        token: string;
      }
    | { state: "absent" | "unresponsive-live" | "incompatible" }
    | { state: "dead-owner"; descriptor: HostDescriptor }
  >;
  removeDeadRollingSlot(paths: Paths, descriptor: HostDescriptor): void;
}
interface Context {
  epoch: number;
  projectRoot: string;
  baseDir: string;
  generation: string;
  discovery: Discovery;
  source: () => Source;
  refreshing?: Promise<Source>;
}

let context: Context | undefined;
let checking: Promise<ReturnType<typeof getProviderHostPoolState>> | undefined;
const unavailable = "host-unavailable";
function current(ctx: Context) {
  return poolEpoch() === ctx.epoch;
}
function classify(host: ProviderHostHandle, expected: Source) {
  const identity = host.descriptor?.sourceIdentity;
  host.stale =
    !identity?.hostDependencySha256 ||
    identity.hostSha256 !== expected.entrySha256 ||
    identity.hostDependencySha256 !== expected.dependencySha256;
}

function newest(a: ProviderHostHandle, b: ProviderHostHandle) {
  return (b.descriptor?.startedAt ?? "").localeCompare(
    a.descriptor?.startedAt ?? "",
  );
}

function elect() {
  const candidates = registeredHosts().filter(
    (h) => !h.status?.retired && !h.status?.shuttingDown,
  );
  const matches = candidates.filter((h) => h.stale === false);
  return (
    matches.sort(
      (a, b) =>
        (b.status?.runtimeCount ?? 0) - (a.status?.runtimeCount ?? 0) ||
        newest(a, b),
    )[0] ?? candidates.sort(newest)[0]
  );
}

async function inspect(ctx: Context, paths: Paths) {
  const result = await ctx.discovery.inspectRollingProviderHost(paths, {
    expectedProjectRoot: ctx.projectRoot,
  });
  if (!current(ctx)) throw new Error("Provider registration closed");
  if (result.state === "dead-owner") {
    ctx.discovery.removeDeadRollingSlot(paths, result.descriptor);
    return;
  }
  if (result.state === "absent") return;
  if (result.state !== "available")
    throw new Error("Rolling host " + result.state);
  const id = basename(paths.runtimeDir);
  const host = await registerHost({
    id,
    socketPath: paths.controlSocketPath,
    token: result.token,
    generation: ctx.generation,
    descriptor: result.descriptor,
    status: result.status,
  });
  if (host.descriptor?.descriptorId !== result.descriptor.descriptorId)
    throw new Error("Provider host changed while registering");
  host.status = result.status;
  return host;
}

async function discover(ctx: Context) {
  const results = await Promise.allSettled(
    ctx.discovery
      .rollingProviderSlots(ctx.baseDir)
      .map((paths) => inspect(ctx, paths)),
  );
  const failure = results.find((r) => r.status === "rejected");
  if (failure) throw failure.reason;
  return results.flatMap((r) =>
    r.status === "fulfilled" && r.value ? [r.value] : [],
  );
}

// The source-checkout scripts are deliberately absent from installed bundles.
async function loadContext(
  environment: RuntimeHostEnvironment,
  projectRoot: string,
  epoch: number,
): Promise<Context> {
  const script = (name: string) =>
    import(pathToFileURL(join(projectRoot, "scripts", name)).href);
  const [discovery, source] = await Promise.all([
    script("provider-runtime-discovery.mjs"),
    script("dev-runtime-source.mjs"),
  ]);
  const baseDir = dirname(environment.socketPath);
  return {
    epoch,
    projectRoot,
    baseDir,
    generation: environment.generation,
    discovery,
    source: () => source.readDevRuntimeSource(projectRoot, "provider-host"),
  };
}

export async function registerProviderHosts(
  environment: RuntimeHostEnvironment,
  projectRoot: string | null,
) {
  const epoch = poolEpoch();
  const base: ProviderHostHandle = { id: "base", ...environment };
  const registration = registerHost(base);
  const slots = async () => {
    if (
      !projectRoot ||
      process.platform !== "linux" ||
      basename(environment.socketPath) !== "control.sock"
    )
      return;
    const ctx = await loadContext(environment, projectRoot, epoch);
    if (!current(ctx)) return;
    context = ctx;
    setUncertainRecovery(async () => {
      await refresh(ctx, base);
      if (!current(ctx) || isDiscoveryUncertain()) return;
      selectActiveHost(elect());
      if (getProviderHostPoolState().deferredReason === unavailable)
        setRolloverReason();
    });
    try {
      const descriptor = ctx.discovery.readProviderHostDescriptor({
        runtimeDir: ctx.baseDir,
        controlSocketPath: environment.socketPath,
        tokenPath: join(ctx.baseDir, "token"),
        descriptorPath: join(ctx.baseDir, "host.json"),
      });
      if (descriptor.sourceIdentity.projectRoot === projectRoot)
        base.descriptor = descriptor;
    } catch {
      // An explicitly supplied socket may have no discovery files.
    }
    await discover(ctx);
    const expected = ctx.source();
    for (const h of [base, ...registeredHosts()]) classify(h, expected);
  };
  const results = await Promise.allSettled([registration, slots()]);
  if (poolEpoch() !== epoch) return false;
  const failed = results.some((r) => r.status === "rejected");
  setDiscoveryUncertain(failed);
  setRolloverReason(failed ? unavailable : undefined);
  if (failed)
    getLogger().error(
      { event: "provider_host_registration_incomplete" },
      "Could not register every provider host",
    );
  selectActiveHost(elect());
  return registeredHosts().length > 0;
}

function populated(host: ProviderHostHandle) {
  const s = host.status;
  return (
    !s ||
    !!(
      s.runtimeCount ||
      s.closingRuntimeCount ||
      s.activeLaunchCount ||
      host.launches ||
      s.activeSessionTurnCount ||
      (host.id !== "base" &&
        (s.retainedGroupCount ||
          s.retainedProcessGroupCount ||
          s.projectServiceWorker))
    )
  );
}

export function rollingHostEnvironment(paths: Paths, baseDir: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^npm_/.test(key) ||
      /^(YEP_DEV_WRAPPER_|YEP_DEV_INSTANCE_|PNPM_|YEP_PROVIDER_RUNTIME_)/i.test(
        key,
      ) ||
      [
        "YEP_SERVER_GENERATION",
        "YEP_DEV_BIND_KEY",
        "NODE_ENV",
        "NODE_PATH",
        "INIT_CWD",
      ].includes(key)
    )
      delete env[key];
  }
  const worker = getModuleEnv("provider-runtime").WORKER_PATH;
  if (worker) env.YEP_PROVIDER_RUNTIME_WORKER_PATH = worker;
  return {
    ...env,
    YEP_PROVIDER_HOST_RUNTIME_ROOT: baseDir,
    YEP_PROVIDER_HOST_RUNTIME_DIR: paths.runtimeDir,
    YEP_PROVIDER_RUNTIME_DIR: paths.runtimeDir,
    YEP_PROVIDER_RUNTIME_SOCKET: paths.controlSocketPath,
    YEP_PROVIDER_RUNTIME_DESCRIPTOR: paths.descriptorPath,
    YEP_PROVIDER_RUNTIME_TOKEN_FILE: paths.tokenPath,
    YEP_PROVIDER_RUNTIME_LOCK: paths.lockPath,
    YEP_PROVIDER_RUNTIME_RECOVERY_LOCK: paths.recoveryLockPath,
    YEP_PROVIDER_RUNTIME_RECEIPTS: paths.receiptPath,
  };
}

async function start(ctx: Context, paths: Paths) {
  const child = spawn(
    process.execPath,
    [
      join(ctx.projectRoot, "scripts/provider-runtime-host.mjs"),
      "--headless",
      "--rolling",
    ],
    {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      cwd: ctx.projectRoot,
      shell: false,
      env: rollingHostEnvironment(paths, ctx.baseDir),
    },
  );
  const waiting = new AbortController();
  const failed = once(child, "exit", { signal: waiting.signal }).then(
    ([code, signal]) => {
      throw new Error(
        `Rolling host exited before registration (${signal ?? code})`,
      );
    },
  );
  child.unref();
  const deadline = Date.now() + 10_000;
  try {
    while (current(ctx) && Date.now() < deadline) {
      const host = await Promise.race([inspect(ctx, paths), failed]);
      if (host && !host.status?.retired) {
        // Files may have changed during startup. The descriptor records the
        // graph the winner of host.lock actually loaded.
        host.stale = false;
        return host;
      }
      await Promise.race([delay(50), failed]);
    }
    throw new Error("Rolling host did not become ready");
  } finally {
    waiting.abort();
  }
}

async function retire(host: ProviderHostHandle) {
  if (host.id === "base" || !host.registered || host.status?.retired) return;
  const result = await requestHostOn<{ retired: boolean; exiting: boolean }>(
    host,
    "retire",
    { reason: "retired rolling host drained" },
    { timeoutMs: 5000 },
  );
  if (!result.retired) throw new Error("Provider host refused retirement");
  if (host.status) host.status.retired = true;
  if (result.exiting) {
    host.registered = false;
    host.socket?.destroy();
  }
}

// Recovery and rollover share the same probes. Only an explicit rollover
// check may start or retire a host.
function refresh(ctx: Context, base: ProviderHostHandle) {
  ctx.refreshing ??= refreshHosts(ctx, base).finally(() => {
    ctx.refreshing = undefined;
  });
  return ctx.refreshing;
}

async function refreshHosts(ctx: Context, base: ProviderHostHandle) {
  try {
    if (!base.registered) await registerHost(base);
    const [discovery, probe] = await Promise.allSettled([
      discover(ctx),
      readHostStatus(base),
    ]);
    if (discovery.status === "rejected") throw discovery.reason;
    if (probe.status === "rejected") throw probe.reason;
    const slots = discovery.value;
    const status = probe.value;
    if (!current(ctx)) throw new Error("Provider registration closed");
    if (
      !base.registered ||
      status.shuttingDown ||
      slots.some((h) => !h.registered) ||
      registeredHosts().some((h) => h !== base && !slots.includes(h))
    )
      throw new Error("Provider hosts changed during discovery");
    const expected = ctx.source();
    for (const h of registeredHosts()) classify(h, expected);
    setDiscoveryUncertain(false);
    return expected;
  } catch (error) {
    if (current(ctx)) setDiscoveryUncertain(true);
    throw error;
  }
}

async function check(ctx: Context) {
  const base = registeredHosts().find((h) => h.id === "base");
  if (!base?.descriptor) return unavailable;
  const expected = await refresh(ctx, base);
  if (!current(ctx) || isDiscoveryUncertain()) return unavailable;
  const hosts = registeredHosts();
  let chosen = elect();
  const name = "r-" + expected.dependencySha256.slice(0, 8);
  const target = chosen?.stale === false ? chosen.id : name;
  if (
    hosts.some(
      (h) => h.id !== target && h.status?.closingRuntimeCount === undefined,
    )
  ) {
    try {
      await verifyCrossHostLaunchOwnership(target);
    } catch (error) {
      if (error instanceof HiddenRuntimeOwnershipError)
        return "hidden-runtime-ownership";
      throw error;
    }
    if (!current(ctx) || isDiscoveryUncertain()) return unavailable;
  }
  if (chosen?.stale !== false) {
    let paths: Paths;
    try {
      paths = ctx.discovery.resolveRollingSlotPaths(ctx.baseDir, name);
    } catch {
      return "socket-path-too-long";
    }
    if (hosts.filter(populated).length >= MAX_CONCURRENT_PROVIDER_HOSTS) {
      selectActiveHost(chosen);
      await Promise.all(
        hosts
          .filter((h) => h !== base && h !== chosen && h.registered)
          .map(retire),
      );
      return "at-host-limit";
    }
    if (hosts.some((h) => h.id === name && h.registered)) {
      selectActiveHost(elect());
      return "slot-occupied";
    }
    chosen = await start(ctx, paths);
  }
  if (!current(ctx) || !chosen.registered || isDiscoveryUncertain())
    return unavailable;
  selectActiveHost(chosen);
  await Promise.all(
    hosts.filter((h) => h !== base && h !== chosen).map(retire),
  );
  return undefined;
}

export async function runProviderHostRollover({
  manual = false,
  autoRolloverEnabled,
}: {
  manual?: boolean;
  autoRolloverEnabled?: boolean;
} = {}) {
  if (autoRolloverEnabled !== undefined) setAutoRollover(autoRolloverEnabled);
  if (process.platform !== "linux") setRolloverReason("unsupported-platform");
  else if (!manual && !getProviderHostPoolState().autoRollover)
    return getProviderHostPoolState();
  else if (!context || !current(context)) setRolloverReason(unavailable);
  else {
    const ctx = context;
    checking ??= check(ctx)
      .catch((error: unknown) => {
        getLogger().error(
          { event: "provider_host_rollover_failed", error: String(error) },
          "Provider host rollover deferred",
        );
        return unavailable;
      })
      .then((reason) => {
        if (current(ctx)) setRolloverReason(reason);
        return getProviderHostPoolState();
      })
      .finally(() => {
        checking = undefined;
      });
    return checking;
  }
  return getProviderHostPoolState();
}

export function configureProviderHostRollover(settings: ServerSettingsService) {
  const update = (enabled: boolean) => {
    setAutoRollover(enabled);
    if (enabled) void runProviderHostRollover({ autoRolloverEnabled: true });
  };
  settings.onSettingsChanged((next, previous) => {
    if (next.providerHostAutoRollover !== previous.providerHostAutoRollover)
      update(next.providerHostAutoRollover);
  });
  update(settings.getSetting("providerHostAutoRollover") === true);
}
