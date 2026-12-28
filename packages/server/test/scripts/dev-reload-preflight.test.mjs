import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import {
  checkDevDependencyDrift,
  checkDevDependencyDriftAsync,
  dependencyManifestPaths,
  installedLock,
  rootLock,
  shouldSkipDevReloadPreflight,
  shouldSkipDevReloadPreflightAsync,
  skipDevReloadPreflightEnv,
} from "../../../../scripts/dev-reload-dependencies.mjs";

import { watchDevDependencies } from "../../src/watcher/DevDependencyWatcher.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const exec = promisify(execFile);
let directory;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ya-reload-preflight-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("dependency drift", () => {
  let lockHeader;
  let wanted;
  beforeAll(async () => {
    const contents = await readFile(join(root, rootLock), "utf8");
    lockHeader = parse(contents.split(/^packages:/m, 1)[0]);
  });
  beforeEach(async () => {
    wanted = structuredClone(lockHeader);
    await mkdir(join(directory, dirname(installedLock)), { recursive: true });
    await writeFile(join(directory, rootLock), stringify(wanted));
    for (const manifest of dependencyManifestPaths) {
      await mkdir(join(directory, dirname(manifest)), { recursive: true });
      await copyFile(join(root, manifest), join(directory, manifest));
    }
  });

  async function installed(value = wanted) {
    await writeFile(join(directory, installedLock), stringify(value));
  }

  async function drift() {
    const sync = checkDevDependencyDrift(directory);
    await expect(checkDevDependencyDriftAsync(directory)).resolves.toEqual(
      sync,
    );
    return sync;
  }

  it("accepts full and core-only install metadata", async () => {
    await installed();
    expect(await drift()).toBeUndefined();
    const core = structuredClone(wanted);
    const coreImporters = [
      ".",
      "packages/client",
      "packages/server",
      "packages/shared",
    ];
    for (const name of Object.keys(core.importers)) {
      if (!coreImporters.includes(name)) delete core.importers[name];
    }
    await installed(core);
    expect(await drift()).toBeUndefined();
  });

  it.each([
    [
      "importer",
      (lock) => {
        lock.importers["packages/server"].dependencies.hono.version = "0.0.0";
      },
    ],
    [
      "overrides",
      (lock) => {
        lock.overrides["bn.js"] = "0.0.0";
      },
    ],
    [
      "patchedDependencies",
      (lock) => {
        Object.values(lock.patchedDependencies)[0].hash = "new";
      },
    ],
  ])(
    "reports changes to %s and clears them after install",
    async (kind, edit) => {
      await installed();
      edit(wanted);
      await writeFile(join(directory, rootLock), stringify(wanted));
      expect((await drift())?.issues).toEqual([
        expect.objectContaining({ kind, path: rootLock }),
      ]);
      await installed();
      expect(await drift()).toBeUndefined();
    },
  );

  it("reports manifest edits even if the lockfiles still agree", async () => {
    await installed();
    const path = "packages/server/package.json";
    const manifest = JSON.parse(await readFile(join(directory, path), "utf8"));
    manifest.dependencies.hono = "^0.0.0";
    await writeFile(join(directory, path), JSON.stringify(manifest));
    expect((await drift())?.issues).toEqual([
      { kind: "manifest-specifiers", path, importer: "packages/server" },
    ]);
  });

  it("compares effective override specifiers and auto-installed peers", async () => {
    const path = "packages/server/package.json";
    const manifest = JSON.parse(await readFile(join(directory, path), "utf8"));
    manifest.dependencies.hono = "^4.0.0";
    manifest.peerDependencies = { tslib: "^2.8.0" };
    wanted.overrides["hono@^4.0.0"] = "4.12.0";
    wanted.importers["packages/server"].dependencies.hono = {
      specifier: "4.12.0",
      version: "4.12.0",
    };
    wanted.importers["packages/server"].dependencies.tslib = {
      specifier: "^2.8.0",
      version: "2.9.1",
    };
    await writeFile(join(directory, path), JSON.stringify(manifest));
    await writeFile(join(directory, rootLock), stringify(wanted));
    await installed();
    expect(await drift()).toBeUndefined();

    manifest.dependencies.hono = "^5.0.0";
    await writeFile(join(directory, path), JSON.stringify(manifest));
    expect((await drift())?.issues).toEqual([
      { kind: "manifest-specifiers", path, importer: "packages/server" },
    ]);
  });

  it("keeps a range of >=6 outside the cross-spawn@7 override", async () => {
    const project = "packages/server";
    const manifestPath = join(directory, project, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.dependencies["cross-spawn"] = ">=6";
    wanted.overrides["cross-spawn@7"] = "7.1.2";
    wanted.importers[project].dependencies["cross-spawn"] = {
      specifier: ">=6",
      version: "7.1.2",
    };
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(join(directory, rootLock), stringify(wanted));
    await installed();
    expect(await drift()).toBeUndefined();
  });

  it("reports missing install metadata", async () => {
    expect((await drift())?.issues).toEqual([
      { kind: "missing-lockfile", path: installedLock },
    ]);
  });

  it("reports an abort during lockfile reads instead of stale dependencies", async () => {
    await installed();
    const controller = new AbortController();
    const pending = checkDevDependencyDriftAsync(directory, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
  });
});

it("uses the same .env and process override precedence for async preflight", async () => {
  const supplied = process.env[skipDevReloadPreflightEnv];
  try {
    delete process.env[skipDevReloadPreflightEnv];
    await writeFile(
      join(directory, ".env"),
      `${skipDevReloadPreflightEnv}=1\n`,
    );
    expect(shouldSkipDevReloadPreflight(directory)).toBe(true);
    await expect(shouldSkipDevReloadPreflightAsync(directory)).resolves.toBe(
      true,
    );
    process.env[skipDevReloadPreflightEnv] = "0";
    expect(shouldSkipDevReloadPreflight(directory)).toBe(false);
    await expect(shouldSkipDevReloadPreflightAsync(directory)).resolves.toBe(
      false,
    );
  } finally {
    if (supplied === undefined) delete process.env[skipDevReloadPreflightEnv];
    else process.env[skipDevReloadPreflightEnv] = supplied;
  }
});

function preflight(checkout) {
  return exec(
    process.execPath,
    [
      "--conditions=source",
      "--experimental-import-meta-resolve",
      join(root, "scripts/dev-reload-preflight.mjs"),
      checkout,
    ],
    { cwd: checkout, timeout: 10_000 },
  );
}

describe("backend preflight", () => {
  it("checks the real server entry point with workspace source exports", async () => {
    await expect(preflight(root)).resolves.toMatchObject({ stderr: "" });
  });

  it.each([
    ["syntax errors", "export const value = ;", "Unexpected"],
    [
      "missing packages",
      'import "absent-package";',
      'Cannot resolve "absent-package"',
    ],
    [
      "unexported subpaths",
      'import "fixture-sdk/unstable";',
      'Cannot resolve "fixture-sdk/unstable"',
    ],
    [
      "exports targeting missing files",
      'import "fixture-sdk/missing";',
      'Cannot resolve "fixture-sdk/missing"',
    ],
  ])("rejects %s in the graph", async (_name, source, expected) => {
    const src = join(directory, "packages/server/src");
    const sdk = join(directory, "packages/server/node_modules/fixture-sdk");
    await mkdir(src, { recursive: true });
    await mkdir(sdk, { recursive: true });
    await writeFile(
      join(sdk, "package.json"),
      JSON.stringify({
        exports: { ".": "./index.js", "./missing": "./missing.js" },
      }),
    );
    await writeFile(
      join(sdk, "index.js"),
      'throw new Error("Should never run")',
    );
    await writeFile(join(sdk, "unstable.js"), "module.exports = {};");
    await writeFile(
      join(src, "index.ts"),
      'import "fixture-sdk"; import "./dependency.js";',
    );
    await writeFile(join(src, "dependency.ts"), source);
    await expect(preflight(directory)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(expected),
    });
  });
});

it("loads compiled dev-reload wiring in a layout without checkout scripts", async () => {
  const dist = join(directory, "packages/server/dist");
  await mkdir(dist, { recursive: true });
  for (const path of [
    "dev-reload-dependencies.ts",
    "yaModuleEnv.ts",
    "watcher/DevDependencyWatcher.ts",
  ]) {
    const source = await readFile(
      join(root, "packages/server/src", path),
      "utf8",
    );
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    });
    const compiled = ts.createSourceFile(
      path,
      outputText,
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.JS,
    );
    for (const declaration of compiled.statements.filter(
      ts.isImportDeclaration,
    )) {
      expect(declaration.moduleSpecifier.text).not.toContain("scripts/");
    }
    if (path === "dev-reload-dependencies.ts") {
      await writeFile(join(dist, "dev-reload-dependencies.mjs"), outputText);
    } else if (path === "yaModuleEnv.ts") {
      await writeFile(join(dist, "yaModuleEnv.js"), outputText);
    }
  }
  await exec(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from "node:assert/strict";
    import { pathToFileURL } from "node:url";
    const adapter = await import(pathToFileURL(process.argv[1]).href);
    await adapter.initializeDevDependencyDrift();
    assert.equal(adapter.getDevReloadSourceRoot(), undefined);
    assert.equal(await adapter.readDevDependencyDrift(), undefined);
    assert.equal(await adapter.getDevDependencyDriftAsync(), undefined);
    assert.equal(await adapter.readDevManualRestartStatus(), undefined);
  `,
      join(dist, "dev-reload-dependencies.mjs"),
    ],
    {
      env: { ...process.env, YEP_DEV_SOURCE_ROOT: directory },
    },
  );
});

it("reads the wrapper fingerprint after the server harvests its private environment", async () => {
  const { getDevManualRestartDescriptorPath, readDevManualRestartStatus } =
    await import("../../src/dev-reload-dependencies.js");
  const { harvestYaModuleEnv } = await import("../../src/yaModuleEnv.js");
  const previous = process.env.YEP_DEV_SOURCE_ROOT;
  process.env.YEP_DEV_SOURCE_ROOT = root;
  try {
    const privateEnv = {
      YEP_DEV_WRAPPER_IDENTITY: "previous-wrapper-fingerprint",
      YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP: "none",
      YEP_PROVIDER_RUNTIME_DESCRIPTOR: join(directory, "host.json"),
    };
    harvestYaModuleEnv(privateEnv);
    expect(privateEnv).toEqual({});
    expect(getDevManualRestartDescriptorPath()).toBeUndefined();
    expect((await readDevManualRestartStatus())?.notice).toEqual({
      components: ["wrapper"],
      ownership: "wrapper",
    });
  } finally {
    if (previous === undefined) delete process.env.YEP_DEV_SOURCE_ROOT;
    else process.env.YEP_DEV_SOURCE_ROOT = previous;
  }
});

it("observes an install that creates and replaces the watched metadata", async () => {
  const paths = new Set();
  const { ready, stop } = watchDevDependencies(directory, (path) =>
    paths.add(path),
  );
  try {
    await ready;
    const metadata =
      process.platform === "win32"
        ? "node_modules/.modules.yaml"
        : installedLock;
    const installedPath = join(directory, metadata);
    await mkdir(dirname(installedPath), { recursive: true });
    await expect.poll(() => paths.has(metadata), { timeout: 5_000 }).toBe(true);
    paths.clear();
    const replacement = join(dirname(installedPath), "next.yaml");
    await writeFile(replacement, "importers: {}");
    await rename(replacement, installedPath);
    await expect.poll(() => paths.has(metadata), { timeout: 5_000 }).toBe(true);
  } finally {
    stop();
  }
});
