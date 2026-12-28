import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";

const require = createRequire(import.meta.url);
const coreImporters = [
  ".",
  "packages/server",
  "packages/shared",
  "packages/client",
];
const dependencyGroups = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
];
const rootLock = "pnpm-lock.yaml";
const installedLock = "node_modules/.pnpm/lock.yaml";

export const dependencyManifestPaths = coreImporters.map((importer) =>
  importer === "." ? "package.json" : `${importer}/package.json`,
);
export { rootLock, installedLock };

export const skipDevReloadPreflightEnv = "YEP_DEV_RELOAD_SKIP_PREFLIGHT";

function skipsPreflight(source) {
  return parseEnv(source)[skipDevReloadPreflightEnv] === "1";
}

export function shouldSkipDevReloadPreflight(root) {
  const supplied = process.env[skipDevReloadPreflightEnv];
  if (supplied !== undefined) return supplied === "1";
  try {
    return skipsPreflight(readFileSync(join(root, ".env"), "utf8"));
  } catch {
    return false;
  }
}

export async function shouldSkipDevReloadPreflightAsync(root, signal) {
  signal?.throwIfAborted();
  const supplied = process.env[skipDevReloadPreflightEnv];
  if (supplied !== undefined) return supplied === "1";
  try {
    const source = await readFile(join(root, ".env"), {
      encoding: "utf8",
      signal,
    });
    signal?.throwIfAborted();
    return skipsPreflight(source);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

const error = "Development dependencies are stale or missing.";
const hint = "Run pnpm install (or pnpm setup:core), then reload.";

const syncParsers = {
  get yaml() {
    return require("yaml");
  },
  get semver() {
    return require("semver");
  },
};
let asyncParsers;

/**
 * Loads the parsers ahead of a check. A broken install can lack either, so a
 * failed load surfaces only where a check uses that parser.
 */
export async function loadDevDependencyParsers() {
  if (asyncParsers) return asyncParsers;
  const [yaml, semver] = await Promise.allSettled([
    import("yaml"),
    import("semver"),
  ]);
  const loaded = (result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value.default;
  };
  const parsers = {
    get yaml() {
      return loaded(yaml);
    },
    get semver() {
      return loaded(semver);
    },
  };
  if (yaml.status === "fulfilled" && semver.status === "fulfilled")
    asyncParsers = parsers;
  return parsers;
}

let desiredSnapshot;
let installedSnapshot;

function snapshot(source, previous, parsers) {
  if (previous?.source === source) return previous;
  // pnpm keeps the install inputs above the package and snapshot graphs.
  const header = source.split(/^(?:packages|snapshots):/m, 1)[0];
  const lock = parsers.yaml.parse(header);
  if (!lock?.importers || typeof lock.importers !== "object") {
    throw new Error("Missing lockfile importers");
  }
  return { source, lock };
}

function installedLockIssue(cause) {
  return {
    issues: [
      {
        kind:
          cause.code === "ENOENT" ? "missing-lockfile" : "unreadable-lockfile",
        path: installedLock,
      },
    ],
    error,
    hint,
  };
}

function desiredLockIssue() {
  return {
    issues: [{ kind: "unreadable-lockfile", path: rootLock }],
    error,
    hint,
  };
}

function packageSelector(selector) {
  const at = selector.indexOf("@", 1);
  return at === -1
    ? { name: selector, range: "" }
    : { name: selector.slice(0, at), range: selector.slice(at + 1) };
}

function readOverrides(overrides) {
  return Object.entries(overrides ?? {}).map(([selector, specifier]) => {
    // A parent selector uses pkg>dep, whereas a version range can use @>=.
    const delimiter = selector.search(/[^ |@]>/);
    return delimiter === -1
      ? { target: packageSelector(selector), specifier }
      : {
          parent: packageSelector(selector.slice(0, delimiter + 1)),
          target: packageSelector(selector.slice(delimiter + 2)),
          specifier,
        };
  });
}

function applyOverride(
  name,
  specifier,
  manifest,
  overrides,
  root,
  importer,
  parsers,
) {
  const { validRange, subset, satisfies } = parsers.semver;
  const matches = (range) =>
    !range ||
    range === specifier ||
    (validRange(specifier) && validRange(range) && subset(specifier, range));
  const options = overrides.filter(
    ({ parent, target }) =>
      target.name === name &&
      matches(target.range) &&
      (!parent ||
        (parent.name === manifest.name &&
          (!parent.range || satisfies(manifest.version, parent.range)))),
  );
  // pnpm prefers matching parent selectors, then version-scoped selectors.
  const preferred =
    options.find((option) => option.parent && option.target.range) ??
    options.find((option) => option.parent) ??
    options.find((option) => option.target.range) ??
    options[0];
  const target = preferred?.specifier ?? specifier;
  if (preferred && /^(?:link|file):/.test(target)) {
    const colon = target.indexOf(":") + 1;
    const path = target.slice(colon);
    if (!isAbsolute(path)) {
      return (
        target.slice(0, colon) +
        relative(join(root, importer), join(root, path)).split(sep).join("/")
      );
    }
  }
  return target;
}

function manifestMatches(
  manifest,
  importer,
  settings,
  overrides,
  root,
  importerName,
  parsers,
) {
  // pnpm merges automatically installed peers into dependencies and records
  // the effective specifier after overrides. Optional and prod deps win over dev.
  const groups = {
    dependencies: { ...manifest.dependencies },
    devDependencies: { ...manifest.devDependencies },
    optionalDependencies: { ...manifest.optionalDependencies },
  };
  if (settings?.autoInstallPeers) {
    for (const [name, value] of Object.entries(
      manifest.peerDependencies ?? {},
    )) {
      if (!dependencyGroups.some((group) => name in groups[group])) {
        groups.dependencies[name] = value;
      }
    }
  }
  for (const name of Object.keys(groups.optionalDependencies)) {
    delete groups.dependencies[name];
    delete groups.devDependencies[name];
  }
  for (const name of Object.keys(groups.dependencies)) {
    delete groups.devDependencies[name];
  }

  return dependencyGroups.every((group) => {
    const expected = Object.fromEntries(
      Object.entries(groups[group])
        .map(([name, specifier]) => [
          name,
          applyOverride(
            name,
            specifier,
            manifest,
            overrides,
            root,
            importerName,
            parsers,
          ),
        ])
        .filter(
          ([, specifier]) =>
            specifier !== "-" &&
            !(
              settings?.excludeLinksFromLockfile &&
              specifier.startsWith("link:")
            ),
        ),
    );
    const actual = Object.fromEntries(
      Object.entries(importer?.[group] ?? {}).map(([name, entry]) => [
        name,
        entry.specifier,
      ]),
    );
    return isDeepStrictEqual(expected, actual);
  });
}

export function checkDevDependencyDrift(root) {
  let installed;
  let desired;
  try {
    installed = installedSnapshot = snapshot(
      readFileSync(join(root, installedLock), "utf8"),
      installedSnapshot,
      syncParsers,
    );
  } catch (cause) {
    return installedLockIssue(cause);
  }
  try {
    desired = desiredSnapshot = snapshot(
      readFileSync(join(root, rootLock), "utf8"),
      desiredSnapshot,
      syncParsers,
    );
  } catch {
    return desiredLockIssue();
  }
  const manifests = dependencyManifestPaths.map((path) => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  });
  return compareInputs(
    root,
    desired.lock,
    installed.lock,
    manifests,
    syncParsers,
  );
}

export async function checkDevDependencyDriftAsync(root, signal) {
  signal?.throwIfAborted();
  const parsers = await loadDevDependencyParsers();
  signal?.throwIfAborted();
  const options = { encoding: "utf8", signal };
  let installed;
  let desired;
  try {
    const source = await readFile(join(root, installedLock), options);
    signal?.throwIfAborted();
    installed = installedSnapshot = snapshot(
      source,
      installedSnapshot,
      parsers,
    );
  } catch (cause) {
    signal?.throwIfAborted();
    return installedLockIssue(cause);
  }
  try {
    const source = await readFile(join(root, rootLock), options);
    signal?.throwIfAborted();
    desired = desiredSnapshot = snapshot(source, desiredSnapshot, parsers);
  } catch {
    signal?.throwIfAborted();
    return desiredLockIssue();
  }
  const manifests = await Promise.all(
    dependencyManifestPaths.map((path) =>
      readFile(join(root, path), options).catch(() => undefined),
    ),
  );
  signal?.throwIfAborted();
  return compareInputs(root, desired.lock, installed.lock, manifests, parsers);
}

function compareInputs(root, desired, installed, manifests, parsers) {
  const issues = [];
  for (const section of ["overrides", "patchedDependencies"]) {
    if (!isDeepStrictEqual(desired[section] ?? {}, installed[section] ?? {})) {
      issues.push({ kind: section, path: rootLock });
    }
  }
  const overrides = readOverrides(installed.overrides);
  for (const [index, importer] of coreImporters.entries()) {
    const current = installed.importers[importer];
    if (!current || !isDeepStrictEqual(desired.importers[importer], current)) {
      issues.push({ kind: "importer", path: rootLock, importer });
    }

    const path = dependencyManifestPaths[index];
    try {
      const manifest = JSON.parse(manifests[index]);
      if (
        !manifestMatches(
          manifest,
          current,
          installed.settings,
          overrides,
          root,
          importer,
          parsers,
        )
      ) {
        issues.push({ kind: "manifest-specifiers", path, importer });
      }
    } catch {
      issues.push({ kind: "unreadable-manifest", path, importer });
    }
  }
  return issues.length ? { issues, error, hint } : undefined;
}
