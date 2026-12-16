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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import {
  checkDevDependencyDrift,
  dependencyManifestPaths,
  installedLock,
  rootLock,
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
  let wanted;
  beforeEach(async () => {
    const contents = await readFile(join(root, rootLock), "utf8");
    wanted = parse(contents.split(/^packages:/m, 1)[0]);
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

  it("accepts full and core-only install metadata", async () => {
    await installed();
    expect(checkDevDependencyDrift(directory)).toBeUndefined();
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
    expect(checkDevDependencyDrift(directory)).toBeUndefined();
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
      expect(checkDevDependencyDrift(directory)?.issues).toEqual([
        expect.objectContaining({ kind, path: rootLock }),
      ]);
      await installed();
      expect(checkDevDependencyDrift(directory)).toBeUndefined();
    },
  );

  it("reports manifest edits even if the lockfiles still agree", async () => {
    await installed();
    const path = "packages/server/package.json";
    const manifest = JSON.parse(await readFile(join(directory, path), "utf8"));
    manifest.dependencies.hono = "^0.0.0";
    await writeFile(join(directory, path), JSON.stringify(manifest));
    expect(checkDevDependencyDrift(directory)?.issues).toEqual([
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
    expect(checkDevDependencyDrift(directory)).toBeUndefined();

    manifest.dependencies.hono = "^5.0.0";
    await writeFile(join(directory, path), JSON.stringify(manifest));
    expect(checkDevDependencyDrift(directory)?.issues).toEqual([
      { kind: "manifest-specifiers", path, importer: "packages/server" },
    ]);
  });

  it("reports missing install metadata", () => {
    expect(checkDevDependencyDrift(directory)?.issues).toEqual([
      { kind: "missing-lockfile", path: installedLock },
    ]);
  });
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

it("observes an install that recreates the virtual store and replaces its lockfile", async () => {
  const paths = new Set();
  const stop = watchDevDependencies(directory, (path) => paths.add(path));
  try {
    const installedPath = join(directory, installedLock);
    await mkdir(dirname(installedPath), { recursive: true });
    await expect.poll(() => paths.has(installedLock)).toBe(true);
    paths.clear();
    const replacement = join(dirname(installedPath), "next.yaml");
    await writeFile(replacement, "importers: {}");
    await rename(replacement, installedPath);
    await expect.poll(() => paths.has(installedLock)).toBe(true);
  } finally {
    stop();
  }
});
