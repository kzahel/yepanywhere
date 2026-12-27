import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { getLogger } from "../../logging/logger.js";
import { providerHostRequestError } from "./provider-memory-budget.mjs";
import { warnOfHostWithoutAdmissionTiers } from "./provider-host-features.js";
import type {
  HostedProviderRuntimeInfo,
  ProviderHostSessionTurnRequest,
} from "./provider-host-types.js";

export const MAX_CONCURRENT_PROVIDER_HOSTS = 2;
const HOST_REQUEST_TIMEOUT_MS = 15_000;
// A cold Windows worker took 17s in the assembled test. Allow the host's
// 30s worker-ready budget plus time for Windows Job assignment.
const WINDOWS_HOST_LAUNCH_TIMEOUT_MS = 45_000;
const HOST_PROTOCOL_VERSION = 3;
let nextRequestId = 1;

interface HostResponse<T> {
  id?: number;
  ok: boolean;
  result?: T;
  error?: string;
}

export interface RuntimeHostEnvironment {
  socketPath: string;
  token: string;
  generation: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface HostDescriptor {
  descriptorId: string;
  startedAt: string;
  sourceIdentity: {
    projectRoot: string;
    hostSha256?: string;
    hostDependencySha256?: string;
  };
}

export interface HostStatus extends Record<string, unknown> {
  runtimeCount: number;
  features?: string[];
  rolling?: boolean;
  retired?: boolean;
  shuttingDown?: boolean;
  closingRuntimeCount?: number;
  activeSessionTurnCount?: number;
  activeLaunchCount?: number;
  retainedGroupCount?: number;
  retainedProcessGroupCount?: number;
  projectServiceWorker?: boolean;
}

export interface ProviderHostHandle extends RuntimeHostEnvironment {
  id: string;
  descriptor?: HostDescriptor;
  status?: HostStatus;
  socket?: Socket;
  registered?: boolean;
  stale?: boolean;
  launches?: number;
}

// Registration owns handles. A runtime stays pinned through detach, worker
// socket loss and failed teardown, until host-confirmed removal or loss
// of the rolling registration. Rediscovery fences starts in the latter case.
const hosts = new Map<string, ProviderHostHandle>();
const owners = new Map<
  string,
  { host: ProviderHostHandle; sessionId?: string; closing: boolean }
>();
const sessionRuntimes = new Map<string, Set<string>>();
function forgetOwner(runtimeId: string) {
  const id = owners.get(runtimeId)?.sessionId;
  owners.delete(runtimeId);
  if (!id) return;
  const ids = sessionRuntimes.get(id);
  ids?.delete(runtimeId);
  if (!ids?.size) sessionRuntimes.delete(id);
}
export function setRuntimeSession(runtimeId: string, sessionId: string) {
  const owner = owners.get(runtimeId);
  if (!owner || owner.sessionId === sessionId) return;
  forgetOwner(runtimeId);
  owners.set(runtimeId, { ...owner, sessionId });
  const ids = sessionRuntimes.get(sessionId) ?? new Set<string>();
  ids.add(runtimeId);
  sessionRuntimes.set(sessionId, ids);
}
const activeListeners = new Set<() => void>();
let active: ProviderHostHandle | undefined;
let autoRollover = false;
let deferredReason: string | undefined;
let uncertain = false;
let epoch = 0;
let recover: (() => Promise<void>) | undefined;
let recovering: Promise<void> | undefined;
let retryAfter = 0;

export function setUncertainRecovery(hook?: () => Promise<void>) {
  recover = hook;
  recovering = undefined;
  retryAfter = 0;
}

function recoverDiscovery() {
  if (recovering) return recovering;
  if (!recover || Date.now() < retryAfter) return;
  const attempt = recover()
    .catch(() => {
      // Keep the fence. A known submission can still be served by its owner.
      if (recovering === attempt) retryAfter = Date.now() + 2_000;
    })
    .finally(() => {
      if (recovering === attempt) recovering = undefined;
    });
  recovering = attempt;
  return attempt;
}

export function poolEpoch() {
  return epoch;
}
export function setDiscoveryUncertain(value: boolean) {
  uncertain = value;
  if (!value) retryAfter = 0;
}
export function isDiscoveryUncertain() {
  return uncertain;
}
export function setAutoRollover(value: boolean) {
  autoRollover = value;
}
export function setRolloverReason(reason?: string) {
  deferredReason = reason;
}
export function registeredHosts() {
  return [...hosts.values()]
    .filter((h) => h.registered)
    .sort(
      (a, b) =>
        Number(b === active) - Number(a === active) ||
        (b.descriptor?.startedAt ?? "").localeCompare(
          a.descriptor?.startedAt ?? "",
        ),
    );
}
export function getActiveProviderHostId() {
  return active?.registered ? active.id : undefined;
}
export function getActiveRollingHostSource() {
  return active?.registered && active.id !== "base"
    ? active.descriptor?.sourceIdentity
    : undefined;
}
export function getSessionProviderHostId(sessionId: string) {
  const matches = [...(sessionRuntimes.get(sessionId) ?? [])].map(
    (id) => owners.get(id)!,
  );
  for (const host of registeredHosts())
    if (matches.some((o) => o.host === host && !o.closing)) return host.id;
  return matches[0]?.host.id;
}
export function isSessionOnDrainingProviderHost(sessionId: string) {
  const id = getSessionProviderHostId(sessionId);
  return !!(
    !uncertain &&
    id &&
    active?.registered &&
    !active.status?.retired &&
    !active.status?.shuttingDown &&
    active.id !== id &&
    hosts.get(id)?.registered
  );
}
export function getProviderHostPoolState() {
  return {
    activeHostId: getActiveProviderHostId() ?? null,
    maxConcurrentHosts: MAX_CONCURRENT_PROVIDER_HOSTS,
    autoRollover,
    deferredReason: deferredReason ?? null,
    hosts: registeredHosts().map((h) => ({
      hostId: h.id,
      hostRole: role(h),
      startedAt: h.descriptor?.startedAt,
      stale: h.stale,
      rolling: h.id !== "base",
      retired: h.status?.retired ?? false,
      runtimeCount: h.status?.runtimeCount,
      closingRuntimeCount: h.status?.closingRuntimeCount,
      activeLaunchCount: h.status?.activeLaunchCount,
      retainedGroupCount:
        h.status?.retainedGroupCount ?? h.status?.retainedProcessGroupCount,
      activeSessionTurnCount: h.status?.activeSessionTurnCount,
    })),
  };
}
function role(host: ProviderHostHandle) {
  return host === active ? ("active" as const) : ("draining" as const);
}
export function onActiveHostChange(listener: () => void) {
  activeListeners.add(listener);
  return () => activeListeners.delete(listener);
}
export function selectActiveHost(host: ProviderHostHandle | undefined) {
  if (host === active) return;
  active = host;
  if (host) void warnOfHostWithoutAdmissionTiers(() => readHostStatus(host));
  for (const listener of activeListeners) listener();
}
function requireHost(host: ProviderHostHandle | undefined) {
  if (!host?.registered)
    throw new Error("Provider runtime host is unavailable");
  return host;
}
export function getRuntimeHost(runtimeId: string) {
  return requireHost(owners.get(runtimeId)?.host);
}
export function activeProviderHost() {
  return requireHost(active);
}
// Startup scans can stall the server event loop for several seconds before
// it processes an already delivered registration or reattach response.
function probeTimeout(host: ProviderHostHandle, rollingMs: number) {
  return host.id === "base" ? HOST_REQUEST_TIMEOUT_MS : rollingMs;
}
export function readHostStatus(host: ProviderHostHandle) {
  return requestHostOn<HostStatus>(
    host,
    "status",
    {},
    { timeoutMs: probeTimeout(host, 3500) },
  ).then((status) => {
    host.status = status;
    return status;
  });
}
export async function getBaseProviderHostStatus() {
  return readHostStatus(requireHost(hosts.get("base")));
}

export function requestHostOn<T>(
  environment: ProviderHostHandle,
  op: string,
  payload: Record<string, unknown> = {},
  options: { timeoutMs?: number; authorize?: () => Promise<void> } = {},
): Promise<T> {
  if (!environment.registered) {
    return Promise.reject(new Error("Provider runtime host is unavailable"));
  }
  const id = nextRequestId++;
  return new Promise<T>((resolve, reject) => {
    const socket = createConnection(environment.socketPath);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      fn();
    };
    const timeout = setTimeout(
      () =>
        finish(() =>
          reject(new Error(`Provider runtime host ${op} timed out`)),
        ),
      options.timeoutMs ?? HOST_REQUEST_TIMEOUT_MS,
    );
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          id,
          token: environment.token,
          generation: environment.generation,
          protocolVersion: HOST_PROTOCOL_VERSION,
          op,
          ...payload,
        })}\n`,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (op === "projectService" && Buffer.byteLength(buffer) > 1024 * 1024) {
        finish(() => reject(new Error("Provider host response exceeds 1 MiB")));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const response = JSON.parse(
          buffer.slice(0, newline),
        ) as HostResponse<T> & { type?: string; authorizationId?: string };
        buffer = buffer.slice(newline + 1);
        if (response.type === "authorize" && response.id === id) {
          const authorize =
            options.authorize ??
            (() => Promise.reject(new Error("No app execution authority")));
          void authorize().then(
            () => {
              if (!socket.destroyed)
                socket.write(
                  `${JSON.stringify({ op: "projectServiceAuthorization", authorizationId: response.authorizationId })}\n`,
                );
            },
            (error: unknown) => {
              if (!socket.destroyed)
                socket.write(
                  `${JSON.stringify({ op: "projectServiceAuthorization", authorizationId: response.authorizationId, error: errorMessage(error) })}\n`,
                );
            },
          );
          return;
        }
        if (!response.ok) {
          finish(() => reject(providerHostRequestError(response, op)));
          return;
        }
        finish(() => resolve(response.result as T));
      } catch (error) {
        finish(() => reject(error));
      }
    });
    socket.on("error", (error) => finish(() => reject(error)));
    socket.on("close", () => {
      if (!settled) finish(() => reject(new Error(`Host closed during ${op}`)));
    });
  });
}

export async function registerHost(environment: ProviderHostHandle) {
  let initial: Ownership[] | undefined;
  const existing = hosts.get(environment.id);
  if (existing?.registered) return existing;
  hosts.set(environment.id, environment);
  const registered = await new Promise<boolean>((resolve) => {
    const socket = createConnection(environment.socketPath);
    environment.socket = socket;
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    };
    const timeout = setTimeout(
      () => {
        socket.destroy();
        finish(false);
      },
      probeTimeout(environment, 3500),
    );
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          id: nextRequestId++,
          token: environment.token,
          generation: environment.generation,
          protocolVersion: HOST_PROTOCOL_VERSION,
          op: "registerServer",
          includeOwnership: true,
        })}\n`,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as HostResponse<{
          protocolVersion?: number;
          ownership?: Ownership[];
        }>;
        initial = response.result?.ownership;
        const registered =
          response.ok &&
          response.result?.protocolVersion === HOST_PROTOCOL_VERSION;
        if (!registered) socket.destroy();
        finish(registered);
      } catch {
        socket.destroy();
        finish(false);
      }
    });
    socket.on("error", () => finish(false));
    socket.on("close", () => {
      if (environment.socket !== socket) return;
      let lostOwners = false;
      if (environment.id !== "base") {
        for (const [id, owner] of owners) {
          if (owner.host !== environment) continue;
          lostOwners = true;
          forgetOwner(id);
        }
      }
      if (
        environment.registered &&
        (!environment.status?.retired || lostOwners)
      ) {
        uncertain = true;
        deferredReason = "host-unavailable";
      }
      environment.registered = false;
      if (hosts.get(environment.id) === environment) {
        hosts.delete(environment.id);
        if (active === environment)
          selectActiveHost(registeredHosts().find((h) => !h.status?.retired));
      }
      if (!settled) finish(false);
    });
  });
  if (
    !registered ||
    environment.socket?.destroyed ||
    hosts.get(environment.id) !== environment
  ) {
    environment.socket?.destroy();
    throw new Error("Could not register provider host " + environment.id);
  }
  environment.registered = true;
  // Seed both hosts before either independent reattach queue starts. This
  // makes duplicate-session preference independent of list response order.
  if (initial) {
    environment.status ??= { runtimeCount: initial.length };
    for (const row of initial) remember(environment, row);
  }
  return environment;
}

export function closeProviderRuntimeHostRegistration() {
  epoch++;
  setUncertainRecovery();
  for (const h of hosts.values()) {
    h.registered = false;
    h.socket?.destroy();
  }
  hosts.clear();
  owners.clear();
  sessionRuntimes.clear();
  active = undefined;
  deferredReason = undefined;
  autoRollover = false;
  uncertain = false;
}

type Ownership = Pick<
  HostedProviderRuntimeInfo,
  "runtimeId" | "sessionId" | "state" | "providerSessionId" | "harness"
>;
function remember(host: ProviderHostHandle, row: Ownership) {
  if (!host.registered) return;
  const previous = row.sessionId && getSessionProviderHostId(row.sessionId);
  if (previous && previous !== host.id && !owners.has(row.runtimeId)) {
    getLogger().warn(
      {
        event: "duplicate_provider_runtime",
        sessionId: row.sessionId,
        hosts: [previous, host.id],
      },
      "Multiple provider hosts report one session",
    );
  }
  const old = owners.get(row.runtimeId);
  if (old && old.host !== host)
    throw new Error("Conflicting provider runtime owner");
  owners.set(row.runtimeId, {
    host,
    sessionId: old?.sessionId,
    closing: row.state === "closing",
  });
  if (row.sessionId) setRuntimeSession(row.runtimeId, row.sessionId);
}

function annotate(host: ProviderHostHandle, row: HostedProviderRuntimeInfo) {
  remember(host, row);
  return { ...row, hostId: host.id, hostRole: role(host) };
}

async function readList(host: ProviderHostHandle, op: "list" | "inventory") {
  const rows = await requestHostOn<HostedProviderRuntimeInfo[]>(
    host,
    op,
    {},
    { timeoutMs: probeTimeout(host, 4000) },
  );
  return rows.map((row) => annotate(host, row));
}

export async function listRuntimes(
  op: "list" | "inventory",
  hostId?: string,
): Promise<HostedProviderRuntimeInfo[]> {
  if (hostId) return readList(requireHost(hosts.get(hostId)), op);
  const results = await Promise.allSettled(
    registeredHosts().map((h) => readList(h, op)),
  );
  const rows = results.flatMap((r) =>
    r.status === "fulfilled" ? r.value : [],
  );
  if (results.length && results.every((r) => r.status === "rejected"))
    throw results[0]!.reason;
  return rows;
}

export class HiddenRuntimeOwnershipError extends Error {
  constructor() {
    super("Cannot verify hidden provider runtime ownership");
  }
}

// Legacy list hides closing and unbound workers. Resample both sides of
// a mismatch because a worker can also leave between the two requests.
async function ownershipSnapshot(host: ProviderHostHandle) {
  for (let attempt = 0; ; attempt++) {
    const status = await readHostStatus(host);
    const full = status.features?.includes("runtime-ownership");
    const rows = await requestHostOn<Ownership[]>(
      host,
      full ? "runtimeOwnership" : "list",
      {},
      { timeoutMs: probeTimeout(host, 4000) },
    );
    if (full || status.runtimeCount === rows.length) return rows;
    if (attempt === 2) throw new HiddenRuntimeOwnershipError();
    await delay(100);
  }
}

async function ownership(host: ProviderHostHandle): Promise<Ownership[]> {
  const known = new Set(
    [...owners].filter(([, owner]) => owner.host === host).map(([id]) => id),
  );
  const rows = await ownershipSnapshot(host);
  requireHost(host);
  for (const row of rows) {
    known.delete(row.runtimeId);
    remember(host, row);
  }
  for (const id of known) forgetOwner(id);
  return rows;
}

export async function verifyCrossHostLaunchOwnership(targetHostId: string) {
  const others = registeredHosts().filter((host) => host.id !== targetHostId);
  return (await Promise.all(others.map(ownership))).flat();
}

// Worker channel closure is not teardown evidence. Reconcile disappearing
// workers against the host, coalescing concurrent exits by registration.
const verifying = new WeakMap<ProviderHostHandle, Promise<Ownership[]>>();
export function verifyRuntimeRemoval(runtimeId: string) {
  const host = owners.get(runtimeId)?.host;
  if (!host?.registered || verifying.has(host)) return;
  const task = ownership(host);
  verifying.set(host, task);
  void task.catch(() => {}).finally(() => verifying.delete(host));
}

export function providerHostForSession(sessionId?: string) {
  const id = sessionId && getSessionProviderHostId(sessionId);
  return id ? requireHost(hosts.get(id)) : activeProviderHost();
}

async function claim(payload: Record<string, unknown>) {
  const sessionId = String(payload.sessionId);
  let id = getSessionProviderHostId(sessionId);
  if (!id && registeredHosts().length > 1) {
    await listRuntimes("list");
    id = getSessionProviderHostId(sessionId);
  }
  if (id) {
    const host = requireHost(hosts.get(id));
    const row = await requestHostOn<HostedProviderRuntimeInfo | null>(
      host,
      "claim",
      payload,
    );
    if (row) return annotate(host, row);
    const remaining = await ownership(host);
    if (remaining.some((r) => r.sessionId === sessionId))
      throw new Error("Provider runtime is still closing");
  }
  for (const host of registeredHosts()) {
    if (host.id === id) continue;
    const row = await requestHostOn<HostedProviderRuntimeInfo | null>(
      host,
      "claim",
      payload,
    );
    if (row) return annotate(host, row);
  }
  return null;
}

// Keep the session fenced while the remote host is admitting the start.
// A concurrent promotion cannot turn an in-flight start into a second one.
const launching = new Set<string>();
async function launch(payload: Record<string, unknown>) {
  if (uncertain) await recoverDiscovery();
  const host = activeProviderHost();
  const id =
    typeof payload.sessionId === "string" ? payload.sessionId : undefined;
  if (uncertain || (id && launching.has(id)))
    throw new Error("Cannot verify unique provider runtime ownership");
  if (id) launching.add(id);
  host.launches = (host.launches ?? 0) + 1;
  try {
    if (id) {
      const rows = await verifyCrossHostLaunchOwnership(host.id);
      if (
        rows.some((row) => row.sessionId === id) ||
        [...owners.values()].some((o) => o.host !== host && o.sessionId === id)
      )
        throw new Error(
          "Provider session already has a live or closing runtime",
        );
    }
    if (host !== active || host.status?.retired || uncertain)
      throw new Error("Active provider host changed during launch");
    const runtime = await requestHostOn<HostedProviderRuntimeInfo>(
      host,
      "launch",
      payload,
      process.platform === "win32"
        ? { timeoutMs: WINDOWS_HOST_LAUNCH_TIMEOUT_MS }
        : undefined,
    );
    if (host.status) host.status.runtimeCount++;
    return annotate(host, runtime);
  } finally {
    if (id) launching.delete(id);
    host.launches--;
  }
}

export async function requestHost<T>(
  op: string,
  payload: Record<string, unknown> = {},
  options?: { timeoutMs?: number; authorize?: () => Promise<void> },
): Promise<T> {
  if (op === "claim") return (await claim(payload)) as T;
  if (op === "launch") return (await launch(payload)) as T;
  const runtimeId = String(payload.runtimeId);
  const host =
    op === "projectService" || op === "retainProcessGroup"
      ? requireHost(hosts.get("base"))
      : getRuntimeHost(runtimeId);
  const result = await requestHostOn<T>(host, op, payload, options);
  if (op === "terminate") {
    forgetOwner(runtimeId);
    if (host.status)
      host.status.runtimeCount = Math.max(0, host.status.runtimeCount - 1);
  }
  if (op === "bind" || op === "setViewerPresence")
    return annotate(host, result as HostedProviderRuntimeInfo) as T;
  return result;
}

export async function broadcastRevocation(
  op: string,
  feature: string,
  payload: Record<string, unknown>,
) {
  const results = await Promise.allSettled(
    registeredHosts().map(async (host) => {
      if ((await readHostStatus(host)).features?.includes(feature))
        await requestHostOn(host, op, payload);
    }),
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}

export async function findSubmission(submissionId: string, interrupt = false) {
  if (uncertain) await recoverDiscovery();
  const missing = Symbol("missing submission");
  try {
    return await Promise.any(
      registeredHosts().map(async (host) => {
        const result = await requestHostOn<Record<string, unknown> | null>(
          host,
          interrupt ? "interruptSessionTurn" : "sessionTurnStatus",
          { submissionId },
          { timeoutMs: probeTimeout(host, 4000) },
        );
        if (!result || (interrupt && !result.status && !result.requested))
          throw missing;
        return { host, result };
      }),
    );
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error;
    for (const failure of error.errors) if (failure !== missing) throw failure;
  }
  if (uncertain) throw new Error("Provider submission ownership is uncertain");
  return null;
}

export async function sessionTurnHost(request: ProviderHostSessionTurnRequest) {
  // findSubmission recovers discovery before querying the submission ledgers.
  const existing = await findSubmission(request.submissionId);
  if (existing) return existing.host;
  const { target } = request;
  const rows = await Promise.all(
    registeredHosts().map(async (host) => ({
      host,
      rows: await ownership(host),
    })),
  );
  if (uncertain) throw new Error("Provider submission ownership is uncertain");
  const matches = rows.filter(({ rows }) =>
    rows.some(
      (row) =>
        row.harness === target.harness &&
        row.providerSessionId === target.providerSessionId,
    ),
  );
  if (matches.length > 1)
    throw new Error("Multiple provider hosts own the session-turn target");
  return matches[0]?.host ?? activeProviderHost();
}
