import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const MiB = 2 ** 20;
const exec = promisify(execFile);
const SNAPSHOT_MS = 1_000;
/**
 * How long a started provider's estimate still counts against headroom. A
 * reading shared by this request can be SNAPSHOT_MS old and take as long to
 * read, and a provider that just reported ready is still allocating.
 */
const SETTLE_MS = 2 * SNAPSHOT_MS;
/** Outlives every bounded sample, so no check can miss a release. */
const RELEASED_RETENTION_MS = 30_000;
/** Memory left available after a launch: the cap, or the share if smaller. */
const TIER_HEADROOM = new Map([
  ["interactive", { cap: 1024 * MiB, share: 16 }],
  ["automated", { cap: 4 * 1024 * MiB, share: 8 }],
  ["auxiliary", { cap: 6 * 1024 * MiB, share: 6 }],
]);
const WINDOWS_PROCESS_QUERY = `
Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,CreationDate | ForEach-Object {
  $started = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().Ticks } else { 0 }
  "{0} {1} 0 {2} {3}" -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize,$started
}
`;

export class ProviderMemoryCapacityError extends Error {
  outcome = "capacity_unavailable";

  constructor(
    message = "Provider launch refused because memory capacity is unavailable",
  ) {
    super(message);
    this.name = "ProviderMemoryCapacityError";
  }
}

export function providerHostRequestError(response, op) {
  const message = response.error ?? `${op} failed`;
  return response.outcome === "capacity_unavailable"
    ? new ProviderMemoryCapacityError(message)
    : new Error(message);
}

function memAvailable() {
  if (process.platform !== "linux") return Infinity;
  try {
    const value = /^MemAvailable:\s+(\d+) kB$/m.exec(
      readFileSync("/proc/meminfo", "utf8"),
    )?.[1];
    return value ? Number(value) * 1024 : Infinity;
  } catch {
    return Infinity;
  }
}

export function readCgroupMemory(read = (file) => readFileSync(file, "utf8")) {
  const root = "/sys/fs/cgroup";
  let total = Infinity;
  let available = Infinity;
  try {
    const membership = /^0::(\/.*)$/m.exec(read("/proc/self/cgroup"))?.[1];
    if (!membership || membership.split("/").includes(".."))
      return { total, available };
    for (
      let path = resolve(root, `.${membership}`);
      path === root || path.startsWith(`${root}/`);
      path = dirname(path)
    ) {
      try {
        const limit = Math.min(
          ...["memory.max", "memory.high"].map((file) => {
            const value = read(join(path, file)).trim();
            return value === "max" ? Infinity : Number(value);
          }),
        );
        if (Number.isFinite(limit)) {
          total = Math.min(total, limit);
          const current = Number(read(join(path, "memory.current")));
          const reclaimable = Number(
            /^inactive_file (\d+)$/m.exec(
              read(join(path, "memory.stat")),
            )?.[1] ?? 0,
          );
          available = Math.min(
            available,
            Math.max(0, limit - current + reclaimable),
          );
        }
      } catch {
        // The controller can be unavailable at an individual hierarchy level.
      }
    }
  } catch {
    // Other cgroup layouts fall back to the runtime's memory constraint.
  }
  return { total, available };
}

async function darwinAvailable() {
  // Older Node and Bun report free pages only in availableMemory().
  const { stdout } = await exec("/usr/bin/vm_stat", {
    timeout: 1_000,
    maxBuffer: 16 * 1024,
    env: { LC_ALL: "C" },
  });
  const pageSize = Number(/page size of (\d+) bytes/.exec(stdout)?.[1]);
  const counts = [
    ...stdout.matchAll(/^Pages (?:free|inactive|purgeable):\s+(\d+)\.$/gm),
  ];
  if (!pageSize || counts.length !== 3)
    throw new Error("Unrecognized vm_stat output");
  return pageSize * counts.reduce((sum, match) => sum + Number(match[1]), 0);
}

const runtimeAvailable = () => process.availableMemory?.() ?? freemem();
const readDarwinAvailable = cachedSample(darwinAvailable, runtimeAvailable);

async function hostMemory() {
  const physical = totalmem();
  const runtimeLimit = process.constrainedMemory?.() || Infinity;
  if (process.platform === "darwin")
    return {
      total: Math.min(physical, runtimeLimit),
      available: await readDarwinAvailable(),
    };
  if (process.platform !== "linux")
    return {
      total: Math.min(physical, runtimeLimit),
      available: runtimeAvailable(),
    };
  const cgroup = readCgroupMemory();
  const linuxAvailable = memAvailable();
  return {
    total: Math.min(physical, cgroup.total, runtimeLimit),
    available: Math.min(
      cgroup.available,
      linuxAvailable,
      runtimeLimit < Math.min(physical, cgroup.total) ||
        !Number.isFinite(Math.min(cgroup.available, linuxAvailable)) ||
        (Number.isFinite(cgroup.total) && !Number.isFinite(cgroup.available))
        ? runtimeAvailable()
        : Infinity,
    ),
  };
}

async function processMemory() {
  const windows = process.platform === "win32";
  const executable = windows
    ? join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      )
    : "/bin/ps";
  const args = windows
    ? ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_QUERY]
    : ["-axo", "pid=,ppid=,pgid=,rss="];
  const { stdout } = await exec(executable, args, {
    timeout: 4_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout
    .trim()
    .split(/\r?\n/)
    .flatMap((line) => {
      const columns = line.trim().split(/\s+/);
      if (
        columns.length !== (windows ? 5 : 4) ||
        columns.some((value) => !/^\d+$/.test(value))
      )
        return [];
      const [pid, parent, group, memory, started] = columns.map(Number);
      return [
        { pid, parent, group, started, bytes: memory * (windows ? 1 : 1024) },
      ];
    });
}

function cachedSample(read, fallback, now = () => performance.now()) {
  let promise;
  let until = -Infinity;
  return () => {
    if (now() >= until) {
      until = Infinity;
      promise = Promise.resolve()
        .then(read)
        .catch(fallback)
        .finally(() => {
          until = now() + SNAPSHOT_MS;
        });
    }
    return promise;
  };
}

function startupBytes(provider) {
  return (provider.startsWith("claude") ? 512 : 384) * MiB;
}

/**
 * Group rows by the root that owns them; a process counts once. `memberPids`
 * names processes known to belong to a root whatever their parent, such as the
 * members of a Windows Job, which has no process group.
 */
function providerTrees(roots, rows) {
  const children = new Map();
  const groups = new Map();
  const byPid = new Map();
  for (const row of rows) byPid.set(row.pid, row);
  for (const row of byPid.values()) {
    const parent = byPid.get(row.parent);
    // Windows can report an orphan's former parent ID after it was reused.
    if (!(row.started && parent?.started && row.started < parent.started)) {
      if (!children.has(row.parent)) children.set(row.parent, []);
      children.get(row.parent).push(row);
    }
    if (!row.group) continue;
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group).push(row);
  }
  const counted = new Set();
  return roots.map((owner) => {
    const { provider, pid, processGroupIds = [], memberPids = [] } = owner;
    const pending = [...(children.get(pid) ?? [])];
    const root = byPid.get(pid);
    if (root) pending.push(root);
    for (const group of processGroupIds)
      pending.push(...(groups.get(group) ?? []));
    for (const member of memberPids) {
      const row = byPid.get(member);
      if (row) pending.push(row);
    }
    const tree = [];
    while (pending.length) {
      const row = pending.pop();
      if (counted.has(row.pid)) continue;
      counted.add(row.pid);
      tree.push(row);
      pending.push(...(children.get(row.pid) ?? []));
    }
    return { provider, startupReserved: owner.startupReserved, rows: tree };
  });
}

/** Proportional set size, which splits shared pages between their users. */
async function linuxProportionalBytes(pid) {
  if (process.platform !== "linux") return undefined;
  const value = /^Pss:\s+(\d+) kB$/m.exec(
    await readFile(`/proc/${pid}/smaps_rollup`, "utf8"),
  )?.[1];
  return value ? Number(value) * 1024 : undefined;
}

export function admissionHeadroom(total, admissionTier) {
  const { cap, share } =
    TIER_HEADROOM.get(admissionTier) ?? TIER_HEADROOM.get("interactive");
  return Math.min(cap, Math.ceil(total / share));
}

export class ProviderMemoryBudget {
  /** Startup estimates; `releasedAt` is set once the provider has started. */
  #reservations = new Set();
  /** Operator budget in bytes; undefined gates on system headroom alone. */
  #budget;
  #readHost;
  #readProcesses;
  #readProportionalBytes;
  #now;
  /** Keyed by snapshot row, so launches sharing a snapshot share the reads. */
  #proportional = new WeakMap();

  constructor({
    limit = process.env.YEP_PROVIDER_MEMORY_LIMIT_MIB,
    readHost = hostMemory,
    readProcesses = processMemory,
    readProportionalBytes = linuxProportionalBytes,
    now = () => performance.now(),
  } = {}) {
    const value = limit?.trim();
    if (
      value &&
      /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value) * MiB)
    )
      this.#budget = Number(value) * MiB;
    this.#readHost = readHost;
    this.#readProcesses = cachedSample(readProcesses, () => [], now);
    this.#readProportionalBytes = readProportionalBytes;
    this.#now = now;
  }

  /** Whether admission also measures each provider's processes. */
  get measuresProviders() {
    return this.#budget !== undefined && this.#budget !== 0;
  }

  /** Estimates of providers still starting, and of those just started. */
  #outstanding(requestedAt) {
    let starting = 0;
    let settling = 0;
    for (const entry of this.#reservations) {
      if (entry.releasedAt === undefined) starting += entry.bytes;
      else if (requestedAt < entry.releasedAt + SETTLE_MS)
        settling += entry.bytes;
      else if (requestedAt >= entry.releasedAt + RELEASED_RETENTION_MS)
        this.#reservations.delete(entry);
    }
    return { starting, settling };
  }

  async #sampleTrees(readRoots) {
    const sample = { rows: [], bytes: new Map() };
    if (!readRoots().some(({ pid, processGroupIds }) => pid || processGroupIds))
      return sample;
    sample.rows = await this.#readProcesses();
    await Promise.all(
      providerTrees(readRoots(), sample.rows)
        .flatMap((tree) => tree.rows)
        .map(async (row) => {
          let read = this.#proportional.get(row);
          if (!read) {
            read = Promise.resolve(row.pid)
              .then(this.#readProportionalBytes)
              .catch(() => undefined);
            this.#proportional.set(row, read);
          }
          sample.bytes.set(row.pid, (await read) ?? row.bytes);
        }),
    );
    return sample;
  }

  async reserve(provider, readRoots, { admissionTier = "interactive" } = {}) {
    if (this.#budget === 0) return () => {};
    const limited = this.#budget !== undefined;
    const requestedAt = this.#now();
    const [{ total, available }, sample] = await Promise.all([
      this.#readHost(),
      limited ? this.#sampleTrees(readRoots) : undefined,
    ]);
    // No await from here to the reservation: roots registered during the
    // samples and competing reservations must both be visible to this check.
    const reservation = startupBytes(provider);
    const { starting, settling } = this.#outstanding(requestedAt);
    const pending = starting + reservation;
    const headroom = admissionHeadroom(total, admissionTier);
    if (sample) {
      const budget = Math.min(total, this.#budget);
      let live = 0;
      for (const tree of providerTrees(readRoots(), sample.rows)) {
        const measured = tree.rows.reduce(
          (sum, row) => sum + (sample.bytes.get(row.pid) ?? row.bytes),
          0,
        );
        const estimate = tree.provider ? startupBytes(tree.provider) : 0;
        live +=
          Math.max(measured, estimate) - (tree.startupReserved ? estimate : 0);
      }
      if (live + pending > budget)
        throw new ProviderMemoryCapacityError(
          `Provider launch refused for provider budget (live estimate ${Math.ceil(live / MiB)} MiB, reserved with request ${Math.ceil(pending / MiB)} MiB, budget ${Math.floor(budget / MiB)} MiB)`,
        );
    }
    const claimed = pending + settling;
    if (available - claimed < headroom)
      throw new ProviderMemoryCapacityError(
        `Provider launch refused for system headroom (available ${Math.floor(available / MiB)} MiB, reserved with request ${Math.ceil(claimed / MiB)} MiB, ${admissionTier} launches keep ${Math.ceil(headroom / MiB)} MiB available)`,
      );
    const entry = { bytes: reservation, releasedAt: undefined };
    this.#reservations.add(entry);
    return (started = true) => {
      if (entry.releasedAt !== undefined) return;
      entry.releasedAt = this.#now();
      if (!started) this.#reservations.delete(entry);
    };
  }
}
