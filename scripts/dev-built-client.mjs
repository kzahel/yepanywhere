import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_MID_BUILD_RETRIES = 1;
const MAX_REPORTED_CHANGED_PATHS = 8;

async function hashPath(hash, filename, ancestors = new Set()) {
  let info;
  try {
    info = await stat(filename);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    hash.update(JSON.stringify([filename, "missing"]));
    return;
  }
  if (info.isDirectory()) {
    const resolved = await realpath(filename);
    if (ancestors.has(resolved))
      throw new Error(
        `Client build input contains a directory cycle: ${filename}`,
      );
    const parents = new Set([...ancestors, resolved]);
    hash.update(JSON.stringify([filename, "directory"]));
    for (const name of (await readdir(filename)).sort()) {
      await hashPath(hash, join(filename, name), parents);
    }
  } else {
    const bytes = await readFile(filename);
    hash.update(JSON.stringify([filename, bytes.length]));
    hash.update(bytes);
  }
}

async function collectFileHashes(
  files,
  rootDir,
  relPath,
  ancestors = new Set(),
) {
  const filename = join(rootDir, relPath);
  let info;
  try {
    info = await stat(filename);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return;
  }
  if (info.isDirectory()) {
    const resolved = await realpath(filename);
    if (ancestors.has(resolved))
      throw new Error(
        `Client build input contains a directory cycle: ${filename}`,
      );
    const parents = new Set([...ancestors, resolved]);
    const names = (await readdir(filename)).sort();
    if (names.length === 0) {
      files.set(relPath, "dir:empty");
      return;
    }
    for (const name of names) {
      await collectFileHashes(files, rootDir, `${relPath}/${name}`, parents);
    }
  } else {
    const bytes = await readFile(filename);
    const digest = createHash("sha256").update(bytes).digest("hex");
    files.set(relPath, `file:${bytes.length}:${digest}`);
  }
}

async function resolveGitVersion(rootDir, env) {
  try {
    const result = await execFileAsync(
      "git",
      ["describe", "--tags", "--always", "--match", "v[0-9]*.[0-9]*.[0-9]*"],
      { cwd: join(rootDir, "packages/client"), env },
    );
    return result.stdout.trim().replace(/^v(?=\d)/, "");
  } catch {
    // vite.config.ts uses the same version when Git is unavailable.
    return "dev";
  }
}

async function snapshotClientFiles(rootDir) {
  const files = new Map();
  for (const directory of ["packages/client", "packages/shared"]) {
    // Root-level files include env files, HTML entries, Vite plugins and configs.
    for (const entry of (
      await readdir(join(rootDir, directory), { withFileTypes: true })
    ).sort((a, b) => a.name.localeCompare(b.name))) {
      const relPath = `${directory}/${entry.name}`;
      const filename = join(rootDir, relPath);
      if (
        entry.isFile() ||
        (entry.isSymbolicLink() && (await stat(filename)).isFile())
      ) {
        await collectFileHashes(files, rootDir, relPath);
      }
    }
  }
  for (const input of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    ".npmrc",
    ".pnpmfile.cjs",
    "packages/client/src",
    "packages/client/public",
    "packages/client/preboot",
    "packages/shared/src",
    "patches",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm/lock.yaml",
  ]) {
    await collectFileHashes(files, rootDir, input);
  }
  return files;
}

/** Content identity of the local Vite build's source, configuration and install. */
async function snapshotClientInputs(rootDir, env) {
  const [version, files] = await Promise.all([
    resolveGitVersion(rootDir, env),
    snapshotClientFiles(rootDir),
  ]);
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify([version, process.version, process.platform, process.arch]),
  );
  hash.update(
    JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))),
  );
  for (const [relPath, digest] of [...files.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    hash.update(JSON.stringify([relPath, digest]));
  }
  return {
    files,
    inputFingerprint: hash.digest("hex"),
  };
}

function diffFileSnapshots(before, after) {
  const changed = [];
  for (const [relPath, digest] of before) {
    if (after.get(relPath) !== digest) changed.push(relPath);
  }
  for (const relPath of after.keys()) {
    if (!before.has(relPath)) changed.push(relPath);
  }
  return changed.sort((a, b) => a.localeCompare(b));
}

function formatChangedPaths(changed) {
  const shown = changed.slice(0, MAX_REPORTED_CHANGED_PATHS);
  const extra = changed.length - shown.length;
  return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ");
}

async function outputFingerprint(directory) {
  const hash = createHash("sha256");
  await hashPath(hash, directory);
  return hash.digest("hex");
}

/** Prepare a complete client build without changing the running server's files. */
export async function prepareBuiltClient(
  rootDir,
  build,
  previous,
  env = process.env,
) {
  const previousIntact =
    previous &&
    previous.outputFingerprint ===
      (await outputFingerprint(previous.directory));
  const cache = join(rootDir, "node_modules", ".cache", "ya-client");

  for (let attempt = 0; attempt <= MAX_MID_BUILD_RETRIES; attempt++) {
    const before = await snapshotClientInputs(rootDir, env);
    if (
      previousIntact &&
      previous.inputFingerprint === before.inputFingerprint
    ) {
      return previous;
    }
    await mkdir(cache, { recursive: true });
    const directory = await mkdtemp(join(cache, "build-"));
    try {
      await build(directory);
      await readFile(join(directory, "index.html"));
      const assets = await readdir(join(directory, "assets"));
      // Compare only client/shared/config/install files so unrelated commits
      // moving `git describe` mid-build do not discard a valid client bundle.
      const afterFiles = await snapshotClientFiles(rootDir);
      const changed = diffFileSnapshots(before.files, afterFiles);
      if (changed.length > 0) {
        await rm(directory, { recursive: true });
        if (attempt < MAX_MID_BUILD_RETRIES) {
          continue;
        }
        throw new Error(
          `Client build inputs changed during build (${formatChangedPaths(changed)}); retry reload`,
        );
      }
      // Keep one previous generation's lazy chunks available after a reload.
      // Only its original assets carry forward, so retention stays bounded.
      for (const name of previousIntact ? previous.assets : []) {
        if (!assets.includes(name)) {
          await copyFile(
            join(previous.directory, "assets", name),
            join(directory, "assets", name),
            constants.COPYFILE_EXCL,
          );
        }
      }
      return {
        directory,
        assets,
        inputFingerprint: before.inputFingerprint,
        outputFingerprint: await outputFingerprint(directory),
      };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
}
