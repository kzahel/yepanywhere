#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { selectBundledYaVersion } from "./runtime-manifest.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, "..");
const rootDir = resolve(desktopDir, "../..");
const resourceDir = join(desktopDir, "src-tauri", "resources", "server");
const resourceParent = dirname(resourceDir);
const serverDir = join(rootDir, "packages", "server");
const deployTarget = "../desktop/src-tauri/resources/server";
const modulesDir = join(resourceDir, "node_modules");
const windowsArm64BunName = "bun-windows-aarch64.exe";
const windowsArm64Bun = join(
  desktopDir,
  "src-tauri",
  "binaries",
  "bun-aarch64-pc-windows-msvc.exe",
);

if (
  resourceDir !==
  join(rootDir, "packages", "desktop", "src-tauri", "resources", "server")
) {
  throw new Error(`Refusing unexpected desktop resource path: ${resourceDir}`);
}

/**
 * Type checking the client needs more than 2 GB, where Node's default heap
 * stops on 7 GB macOS runners. A caller's own limit wins. The npm bundle's
 * build does the same in `scripts/build-bundle.ts`.
 */
function buildEnv() {
  const inherited = process.env.NODE_OPTIONS ?? "";
  if (/--max[-_]old[-_]space[-_]size/.test(inherited)) return process.env;
  return {
    ...process.env,
    NODE_OPTIONS: `${inherited} --max-old-space-size=4096`.trim(),
  };
}

function runPnpm(args, cwd = rootDir) {
  const pnpmCli = process.env.npm_execpath;
  if (!pnpmCli) {
    throw new Error("npm_execpath is unavailable; run through pnpm");
  }
  const result = spawnSync(process.execPath, [pnpmCli, ...args], {
    cwd,
    env: buildEnv(),
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error(
      `pnpm ${args.join(" ")} failed with ${result.status}: ${result.error ?? "unknown error"}`,
    );
  }
}

function runGit(args) {
  const result = spawnSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (result.status !== 0) return "unknown";
  return result.stdout.trim();
}

function detectTargetTriple() {
  const explicit = process.env.TARGET_TRIPLE?.trim();
  if (explicit) return explicit;
  const result = spawnSync("rustc", ["--print", "host-tuple"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `Could not detect desktop target triple: ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.trim();
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function removeTree(path) {
  rmSync(path, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
}

function packageRoots(directory) {
  if (!existsSync(directory)) return [];
  const roots = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const entryPath = join(directory, entry.name);
    if (entry.name.startsWith("@")) {
      for (const child of readdirSync(entryPath, { withFileTypes: true })) {
        roots.push(join(entryPath, child.name));
      }
    } else {
      roots.push(entryPath);
    }
  }
  return roots;
}

function packageIdentity(packageRoot) {
  const packagePath = join(packageRoot, "package.json");
  if (!existsSync(packagePath)) return null;
  const manifest = JSON.parse(readFileSync(packagePath, "utf8"));
  return manifest.name && manifest.version
    ? { name: manifest.name, version: manifest.version }
    : null;
}

function collectDeployedPackages(storeDir) {
  const packages = new Map();
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const packageRoot of packageRoots(
      join(storeDir, entry.name, "node_modules"),
    )) {
      const identity = packageIdentity(packageRoot);
      if (!identity) continue;
      const versions = packages.get(identity.name) ?? new Set();
      versions.add(identity.version);
      packages.set(identity.name, versions);
    }
  }
  return packages;
}

function prunePhysicalModules(directory, deployedPackages) {
  if (!existsSync(directory)) return;
  // Every hoisted node_modules level, including nested ones such as
  // sharp/node_modules, gets a .bin of CLI links the runtime never uses.
  removeTree(join(directory, ".bin"));
  for (const packageRoot of packageRoots(directory)) {
    const identity = packageIdentity(packageRoot);
    if (
      !identity ||
      !deployedPackages.get(identity.name)?.has(identity.version)
    ) {
      removeTree(packageRoot);
      continue;
    }
    prunePhysicalModules(join(packageRoot, "node_modules"), deployedPackages);
  }

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith("@")) {
      const scopeDir = join(directory, entry.name);
      if (readdirSync(scopeDir).length === 0) {
        removeTree(scopeDir);
      }
    }
  }
}

function assertPhysicalTree(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (lstatSync(entryPath).isSymbolicLink()) {
      throw new Error(
        `Desktop resource contains a filesystem link: ${entryPath}`,
      );
    }
    if (entry.isDirectory()) {
      assertPhysicalTree(entryPath);
    }
  }
}

runPnpm(["--filter", "@yep-anywhere/shared", "build"]);
runPnpm(["--filter", "@yep-anywhere/client", "build"]);
runPnpm(["--filter", "@yep-anywhere/server", "build"]);

if (existsSync(resourceDir)) {
  removeTree(resourceDir);
}
mkdirSync(resourceParent, { recursive: true });

runPnpm(
  [
    "--prefer-offline",
    "--frozen-lockfile",
    "--config.virtual-store-dir-max-length=32",
    "--config.ignore-scripts=true",
    "--filter",
    ".",
    "deploy",
    "--legacy",
    "--prod",
    deployTarget,
  ],
  serverDir,
);

// pnpm 10 on Windows currently mirrors attempted .bin links beneath the
// filtered package when the deploy target is elsewhere in the workspace.
// They are not part of the deployment and can otherwise dirty the checkout.
const shadowResourceDir = join(serverDir, relative(rootDir, resourceDir));
if (existsSync(shadowResourceDir)) {
  removeTree(shadowResourceDir);
}

const deployedPackages = collectDeployedPackages(join(modulesDir, ".pnpm"));
removeTree(modulesDir);

// NSIS does not preserve pnpm's junction-based isolated layout. Materialize a
// hoisted tree from the workspace lock, then prune it back to the exact package
// name/version closure recorded by the isolated deployment above.
const moduleWorkspace = mkdtempSync(join(tmpdir(), "yep-desktop-modules-"));
try {
  mkdirSync(join(moduleWorkspace, "packages", "server"), { recursive: true });
  mkdirSync(join(moduleWorkspace, "packages", "shared"), { recursive: true });
  cpSync(
    join(rootDir, "packages", "server", "package.json"),
    join(moduleWorkspace, "packages", "server", "package.json"),
  );
  cpSync(
    join(rootDir, "packages", "shared", "package.json"),
    join(moduleWorkspace, "packages", "shared", "package.json"),
  );
  cpSync(
    join(rootDir, "pnpm-lock.yaml"),
    join(moduleWorkspace, "pnpm-lock.yaml"),
  );
  // The lockfile records workspace-level resolution settings such as
  // overrides. Keep the temporary install on the exact same configuration so
  // frozen installs continue to validate after those settings move or grow.
  cpSync(
    join(rootDir, "pnpm-workspace.yaml"),
    join(moduleWorkspace, "pnpm-workspace.yaml"),
  );
  // patchedDependencies paths are relative to the copied workspace file.
  if (existsSync(join(rootDir, "patches"))) {
    cpSync(join(rootDir, "patches"), join(moduleWorkspace, "patches"), {
      recursive: true,
    });
  }
  cpSync(join(rootDir, "package.json"), join(moduleWorkspace, "package.json"));
  runPnpm(
    [
      "--prefer-offline",
      "--config.ignore-scripts=true",
      "--config.node-linker=hoisted",
      "--filter",
      "@yep-anywhere/server",
      "install",
      "--prod",
      "--frozen-lockfile",
    ],
    moduleWorkspace,
  );
  cpSync(join(moduleWorkspace, "node_modules"), modulesDir, {
    recursive: true,
  });
} finally {
  removeTree(moduleWorkspace);
}
removeTree(join(modulesDir, ".pnpm"));
rmSync(join(modulesDir, ".modules.yaml"), { force: true });
prunePhysicalModules(modulesDir, deployedPackages);

const sharedTarget = join(modulesDir, "@yep-anywhere", "shared");
mkdirSync(sharedTarget, { recursive: true });
cpSync(
  join(rootDir, "packages", "shared", "dist"),
  join(sharedTarget, "dist"),
  {
    recursive: true,
  },
);
cpSync(
  join(rootDir, "packages", "shared", "package.json"),
  join(sharedTarget, "package.json"),
);
assertPhysicalTree(modulesDir);

cpSync(
  join(rootDir, "packages", "client", "dist"),
  join(resourceDir, "client-dist"),
  {
    recursive: true,
  },
);

const targetTriple = detectTargetTriple();
if (targetTriple === "x86_64-pc-windows-msvc") {
  if (!existsSync(windowsArm64Bun)) {
    throw new Error(
      `Windows ARM64 Bun runtime not found at ${windowsArm64Bun}`,
    );
  }
  cpSync(windowsArm64Bun, join(resourceDir, windowsArm64BunName));
}

for (const name of ["src", "test", "tsconfig.json", "vitest.config.ts"]) {
  const candidate = join(resourceDir, name);
  if (existsSync(candidate)) {
    removeTree(candidate);
  }
}

const rootPackage = JSON.parse(
  readFileSync(join(rootDir, "package.json"), "utf8"),
);
const desktopPackage = JSON.parse(
  readFileSync(join(desktopDir, "package.json"), "utf8"),
);
const serverPackage = JSON.parse(
  readFileSync(join(rootDir, "packages", "server", "package.json"), "utf8"),
);
const runtimeVersions = JSON.parse(
  readFileSync(join(desktopDir, "runtime-versions.json"), "utf8"),
);
const bundledYaVersion = selectBundledYaVersion(
  runGit(["describe", "--tags", "--always", "--dirty", "--match", "v[0-9]*"]),
  rootPackage.version,
);
const manifest = {
  schemaVersion: 1,
  desktopVersion: desktopPackage.version,
  yepVersion: bundledYaVersion,
  serverPackageVersion: serverPackage.version,
  commit: runGit(["rev-parse", "HEAD"]),
  bunVersion: runtimeVersions.bun.version,
  windowsArm64BunSha256:
    targetTriple === "x86_64-pc-windows-msvc"
      ? hashFile(join(resourceDir, windowsArm64BunName))
      : undefined,
  lockfileSha256: hashFile(join(rootDir, "pnpm-lock.yaml")),
  serverEntrySha256: hashFile(join(resourceDir, "dist", "index.js")),
  clientIndexSha256: hashFile(join(resourceDir, "client-dist", "index.html")),
};
writeFileSync(
  join(resourceDir, "desktop-runtime-manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);

console.log(
  `Desktop server resource ready at ${relative(rootDir, resourceDir)}`,
);
