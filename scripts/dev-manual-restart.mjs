import { execFile } from "node:child_process";
import { realpath } from "node:fs";
import { promisify } from "node:util";
import { readDevRuntimeSourceAsync } from "./dev-runtime-source.mjs";
import { isSameProviderProcess } from "./provider-process-identity.mjs";
import { readProviderHostDescriptorAsync } from "./provider-runtime-discovery.mjs";

// The host records its root with JavaScript realpath. `fs/promises` uses the
// native variant, which spells some Windows paths differently.
const realpathAsync = promisify(realpath);

function devProviderHostPaths(env = process.env) {
  const {
    YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP: ownership,
    YEP_PROVIDER_RUNTIME_DIR: runtimeDir,
    YEP_PROVIDER_RUNTIME_DESCRIPTOR: descriptorPath,
    YEP_PROVIDER_RUNTIME_SOCKET: controlSocketPath,
    YEP_PROVIDER_RUNTIME_TOKEN_FILE: tokenPath,
  } = env;
  if (
    ownership === "none" ||
    !runtimeDir ||
    !descriptorPath ||
    !controlSocketPath ||
    !tokenPath
  )
    return;
  return { runtimeDir, descriptorPath, controlSocketPath, tokenPath };
}

async function readHostDescriptor(root, paths, signal) {
  try {
    const descriptor = await readProviderHostDescriptorAsync(paths, signal);
    if (descriptor.sourceIdentity.projectRoot === root) return descriptor;
  } catch (error) {
    // A removed descriptor is evidence of absence. An unreadable one is not.
    if (error?.code !== "ENOENT") throw error;
  }
}

async function legacyHostOwnership(pid, wrapperPid, signal) {
  if (process.platform === "win32" || !wrapperPid) return "external";
  const { stdout } = await promisify(execFile)(
    "ps",
    ["-o", "ppid=", "-p", String(pid)],
    {
      encoding: "utf8",
      timeout: 1_000,
      signal,
    },
  );
  return stdout.trim() === wrapperPid ? "wrapper" : "external";
}

export async function readDevManualRestartStatus(
  root,
  env = process.env,
  signal,
  activeHost,
) {
  const canonicalRoot = await realpathAsync(root);
  const hostPaths = devProviderHostPaths(env);
  const [wrapper, host] = await Promise.all([
    readDevRuntimeSourceAsync(canonicalRoot, "wrapper", signal),
    hostPaths &&
      readDevRuntimeSourceAsync(canonicalRoot, "provider-host", signal),
  ]);
  const descriptor =
    hostPaths && (await readHostDescriptor(canonicalRoot, hostPaths, signal));
  const identity = descriptor?.sourceIdentity;
  const wrapperStartupHash = env.YEP_DEV_WRAPPER_IDENTITY;
  let wrapperChanged =
    !!wrapperStartupHash && wrapperStartupHash !== wrapper.dependencySha256;
  let ownership = "wrapper";
  let hostChanged = false;
  let verifyHost;

  const legacyWrapperChanged =
    !wrapperStartupHash &&
    identity?.launcherSha256 &&
    identity.launcherSha256 !== wrapper.entrySha256;
  // The base descriptor still identifies a legacy wrapper after promotion.
  const running = activeHost ?? identity;
  const possibleHostChange =
    running &&
    host &&
    (running.hostSha256 !== host.entrySha256 ||
      !running.hostDependencySha256 ||
      running.hostDependencySha256 !== host.dependencySha256);
  if (activeHost) {
    hostChanged = !!possibleHostChange;
    if (hostChanged) ownership = "external";
  }

  if (descriptor && (legacyWrapperChanged || possibleHostChange)) {
    const verifyOwner = (signal) =>
      isSameProviderProcess(descriptor.owner, signal);
    if (await verifyOwner(signal)) {
      verifyHost = verifyOwner;
      wrapperChanged ||= !!legacyWrapperChanged;
      hostChanged = !!possibleHostChange;
      if (hostChanged && !activeHost) {
        const ownershipAtLaunch = env.YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP;
        ownership =
          ownershipAtLaunch === "wrapper" || ownershipAtLaunch === "external"
            ? ownershipAtLaunch
            : await legacyHostOwnership(
                descriptor.owner.pid,
                env.YEP_DEV_WRAPPER_PID,
                signal,
              );
      }
    }
  }

  const components = [];
  if (wrapperChanged) components.push("wrapper");
  if (hostChanged) components.push("provider-host");
  return {
    files: [...new Set([...wrapper.paths, ...(host?.paths ?? [])])].sort(),
    verifyHost,
    notice: components.length ? { components, ownership } : undefined,
  };
}
