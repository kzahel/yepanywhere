import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { readDevRuntimeSource } from "./dev-runtime-source.mjs";
import { processIdentityState } from "./provider-process-identity.mjs";
import { readProviderHostDescriptor } from "./provider-runtime-discovery.mjs";

function devProviderHostPaths(env = process.env) {
  const {
    YEP_DEV_PROVIDER_HOST_OWNERSHIP: ownership,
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

function readHostDescriptor(root, paths) {
  try {
    const descriptor = readProviderHostDescriptor(paths);
    if (descriptor.sourceIdentity.projectRoot === root) return descriptor;
  } catch {
    // A descriptor can disappear during host shutdown or replacement.
  }
}

function legacyHostOwnership(pid, wrapperPid) {
  if (!wrapperPid) return "external";
  try {
    const parent = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (parent === wrapperPid) return "wrapper";
  } catch {
    // The host can exit between reading its descriptor and checking its parent.
  }
  return "external";
}

export function readDevManualRestartStatus(root, env = process.env) {
  const canonicalRoot = realpathSync(root);
  const wrapper = readDevRuntimeSource(canonicalRoot, "wrapper");
  const hostPaths = devProviderHostPaths(env);
  const host =
    hostPaths && readDevRuntimeSource(canonicalRoot, "provider-host");
  const descriptor = hostPaths && readHostDescriptor(canonicalRoot, hostPaths);
  const identity = descriptor?.sourceIdentity;
  const wrapperStartupHash = env.YEP_DEV_WRAPPER_IDENTITY;
  let wrapperChanged =
    !!wrapperStartupHash && wrapperStartupHash !== wrapper.dependencySha256;
  let ownership = "wrapper";
  let hostChanged = false;

  const legacyWrapperChanged =
    !wrapperStartupHash &&
    identity?.launcherSha256 &&
    identity.launcherSha256 !== wrapper.entrySha256;
  const possibleHostChange =
    identity?.hostSha256 &&
    (identity.hostSha256 !== host?.entrySha256 ||
      (identity.hostDependencySha256 &&
        identity.hostDependencySha256 !== host?.dependencySha256));

  if (descriptor && (legacyWrapperChanged || possibleHostChange)) {
    let live = false;
    try {
      live = processIdentityState(descriptor.owner) === "same";
    } catch {
      // An inaccessible owner is insufficient evidence for a restart notice.
    }
    if (live) {
      wrapperChanged ||= !!legacyWrapperChanged;
      hostChanged = !!possibleHostChange;
      if (hostChanged) {
        const ownershipAtLaunch = env.YEP_DEV_PROVIDER_HOST_OWNERSHIP;
        ownership =
          ownershipAtLaunch === "wrapper" || ownershipAtLaunch === "external"
            ? ownershipAtLaunch
            : legacyHostOwnership(
                descriptor.owner.pid,
                env.YEP_DEV_WRAPPER_PID,
              );
      }
    }
  }

  const components = [];
  if (wrapperChanged) components.push("wrapper");
  if (hostChanged) components.push("provider-host");
  return {
    files: [...new Set([...wrapper.paths, ...(host?.paths ?? [])])].sort(),
    descriptorPath: hostPaths?.descriptorPath,
    notice: components.length ? { components, ownership } : undefined,
  };
}
