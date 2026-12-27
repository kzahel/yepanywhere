import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  readWindowsProcessStartTime,
  readWindowsProcessStartTimeAsync,
} from "./provider-windows-process.mjs";

export { probeWindowsJobCapability as windowsProviderHostCapability } from "./provider-windows-process.mjs";

// macOS ships this interpreter and Foundation on both arm64 and x64. The
// Objective-C bridge calls libproc directly: no compiler, Python, native addon,
// or human-readable/second-resolution ps timestamp is involved. Keep this
// literal here so it participates in the host's transitive source fingerprint.
const DARWIN_IDENTITY_SCRIPT = `
ObjC.import("Foundation");
ObjC.bindFunction("proc_pidinfo", ["int", ["int", "int", "uint64_t", "void *", "int"]]);
function run(argv) {
  var data = $.NSMutableData.dataWithLength(136);
  var size = $.proc_pidinfo(Number(argv[0]), 3, 1, data.mutableBytes, 136);
  return JSON.stringify({size: size, data: ObjC.unwrap(data.base64EncodedStringWithOptions(0))});
}`;

function parseLinuxProcessStartTime(stat, pid) {
  const commandEnd = stat.lastIndexOf(")");
  const startTime =
    commandEnd < 0
      ? undefined
      : stat
          .slice(commandEnd + 1)
          .trim()
          .split(/\s+/)[19];
  if (!startTime || !/^\d+$/.test(startTime)) {
    throw new Error(`Ambiguous process ${pid} start identity`);
  }
  return startTime;
}

export function readLinuxProcessStartTime(pid) {
  try {
    return parseLinuxProcessStartTime(
      readFileSync(`/proc/${pid}/stat`, "utf8"),
      pid,
    );
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
    throw error;
  }
}

const darwinIdentityOptions = {
  encoding: "utf8",
  // Intel macOS CI run 36796881935 exhausted the original 1s probe
  // repeatedly during /api/version readiness. Allow 3x that observed
  // limit while keeping identity errors fail-closed and bounded.
  timeout: 3_000,
  maxBuffer: 4096,
};

function darwinIdentityArgs(pid) {
  return ["-l", "JavaScript", "-e", DARWIN_IDENTITY_SCRIPT, String(pid)];
}

function parseDarwinProcessStartTime(stdout, pid) {
  const result = JSON.parse(stdout);
  if (result.size === 0) {
    // A failed libproc read is NOT absence. Confirm ESRCH separately; access
    // denial, bridge failure, and races with PID reuse must fail closed.
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") return null;
      throw error;
    }
    throw new Error(`Inaccessible process ${pid} start identity`);
  }
  const data = Buffer.from(result.data, "base64");
  // Public proc_bsdinfo ABI (sys/proc_info.h): fixed-width fields on both
  // supported Mac architectures. Validate the complete record before use.
  if (
    result.size !== 136 ||
    data.length !== 136 ||
    data.readUInt32LE(12) !== pid
  ) {
    throw new Error(`Ambiguous process ${pid} start identity`);
  }
  const seconds = data.readBigUInt64LE(120);
  const micros = data.readBigUInt64LE(128);
  if (seconds === 0n || micros >= 1_000_000n)
    throw new Error(`Ambiguous process ${pid} start identity`);
  return `darwin:${seconds}:${micros}`;
}

export function readProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid process id");
  if (process.platform === "linux") return readLinuxProcessStartTime(pid);
  if (process.platform === "win32" && !process.versions.bun)
    return readWindowsProcessStartTime(pid);
  if (process.platform !== "darwin" || process.versions.bun) {
    throw new Error("Provider process identity is unsupported on this runtime");
  }
  return parseDarwinProcessStartTime(
    execFileSync("/usr/bin/osascript", darwinIdentityArgs(pid), {
      ...darwinIdentityOptions,
      stdio: ["ignore", "pipe", "pipe"],
    }),
    pid,
  );
}

export async function readProcessStartTimeAsync(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid process id");
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, {
        encoding: "utf8",
        signal,
      });
      return parseLinuxProcessStartTime(stat, pid);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
      throw error;
    }
  }
  if (process.platform === "win32" && !process.versions.bun)
    return readWindowsProcessStartTimeAsync(pid, signal);
  if (process.platform !== "darwin" || process.versions.bun) {
    throw new Error("Provider process identity is unsupported on this runtime");
  }
  const { stdout } = await promisify(execFile)(
    "/usr/bin/osascript",
    darwinIdentityArgs(pid),
    {
      ...darwinIdentityOptions,
      signal,
    },
  );
  return parseDarwinProcessStartTime(stdout, pid);
}

export async function isSameProviderProcess(target, signal) {
  return (
    (await readProcessStartTimeAsync(target.pid, signal)) === target.startTime
  );
}

let ownWindowsStartTime;

export function captureProcessIdentity(pid = process.pid) {
  // A process cannot outlive its own identity, and each Windows read starts a
  // helper process, so startup reads this process's only once.
  const cacheable = process.platform === "win32" && pid === process.pid;
  const startTime =
    (cacheable && ownWindowsStartTime) || readProcessStartTime(pid);
  if (!startTime)
    throw new Error(`Cannot capture process ${pid} start identity`);
  if (cacheable) ownWindowsStartTime = startTime;
  return { pid, startTime };
}

export function processIdentityState(target) {
  const current = readProcessStartTime(target.pid);
  return current === null
    ? "absent"
    : current === target.startTime
      ? "same"
      : "different";
}

export function processGroupAlive(processGroupId) {
  if (process.platform === "win32")
    throw new Error("POSIX process groups are unsupported on Windows");
  if (!Number.isInteger(processGroupId) || processGroupId <= 1)
    throw new Error("Invalid process group id");
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return true;
    throw error;
  }
}

export function processGroupIdentityState(target) {
  if (!processGroupAlive(target.processGroupId)) return "absent";
  if (!target.leaderStartTime)
    throw new Error("Ambiguous process group identity");
  const current = readProcessStartTime(target.processGroupId);
  // A Unix process-group id remains reserved while its original descendants
  // belong to it, even after the leader exits. Only proven absence permits this.
  return current === null || current === target.leaderStartTime
    ? "same"
    : "different";
}

export function isOwnedProcessGroupAlive(target) {
  const state = processGroupIdentityState(target);
  if (state === "different")
    throw new Error(
      `Process group ${target.processGroupId} identity is ambiguous`,
    );
  return state === "same";
}

export function providerHostCapability({
  platform = process.platform,
  bun = Boolean(process.versions.bun),
  probe = true,
} = {}) {
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32")
    return { supported: false, reason: "unsupported-platform" };
  if (platform !== "linux" && bun)
    return {
      supported: false,
      reason: `${platform === "darwin" ? "macOS" : "Windows"} Bun provider hosting is not verified`,
    };
  if (probe) {
    try {
      captureProcessIdentity();
    } catch (error) {
      return {
        supported: false,
        reason: `Process identity probe failed: ${error.message}`,
      };
    }
  }
  return { supported: true };
}

export function providerHostEnabled({
  env = process.env,
  platform = process.platform,
} = {}) {
  const configured = env.YEP_PROVIDER_HOST_ENABLED?.trim().toLowerCase();
  if (configured === "true") return true;
  if (configured === "false") return false;
  if (configured) {
    throw new Error("YEP_PROVIDER_HOST_ENABLED must be true or false");
  }
  return platform === "linux";
}

/** Whether this names a Windows pipe, which file system calls must not touch. */
export function isNamedPipePath(value) {
  return typeof value === "string" && /^\\\\\.\\pipe\\[^\\]+$/i.test(value);
}

export function assertProviderSocketPath(path, platform = process.platform) {
  if (platform === "win32") {
    if (!isNamedPipePath(path) || path.length > 256)
      throw new Error(`Provider host endpoint is not a named pipe: ${path}`);
    return;
  }
  const limit = platform === "darwin" ? 103 : 107;
  if (Buffer.byteLength(path) > limit)
    throw new Error(
      `Provider host socket path exceeds ${limit} bytes; set YEP_PROVIDER_HOST_RUNTIME_DIR to a shorter private directory: ${path}`,
    );
}
