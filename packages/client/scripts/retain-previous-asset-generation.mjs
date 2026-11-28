#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST_PATH = resolve(SCRIPT_DIR, "../dist-remote");
const MANIFEST_FILE = "asset-generation.json";
const IN_PROGRESS_MARKER = ".asset-generation-in-progress";
export const ASSETS_NOT_FOUND_PATH = "assets/404.html";
const ASSETS_NOT_FOUND_HTML =
  '<!doctype html><meta charset="utf-8"><title>Not Found</title>Asset not found.\n';

export const DEFAULT_MAX_AGE_HOURS = 168;
export const DEFAULT_MAX_GENERATIONS = 20;
export const DEFAULT_MAX_TOTAL_ASSETS = 5_000;
export const DEFAULT_MAX_DEPLOYMENT_FILES = 15_000;
export const DEFAULT_MAX_RETAINED_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_ASSET_BYTES = 24 * 1024 * 1024;

// Input validation ceilings are deliberately decoupled from output retention
// caps so lowering output limits can prune optional older generations cleanly.
const MAX_INPUT_MANIFEST_ASSETS = 20_000;
const MAX_INPUT_ASSET_BYTES = 100 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const COPY_CONCURRENCY = 8;

function resolveFromCwd(value) {
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

function valueAfter(argv, index, option) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${option} requires a value`);
  }
  return value;
}

function parsePositiveIntegerOption(value, option) {
  if (!/^\d+$/u.test(value)) {
    throw new Error(`${option} must be a positive integer`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${option} must be a positive integer`);
  }
  return parsed;
}

function validateCommitSha(value, option = "commitSha") {
  if (typeof value !== "string" || !/^[0-9a-f]{7,64}$/iu.test(value)) {
    throw new Error(`${option} must be a 7-64 character hex commit SHA`);
  }
  return value.toLowerCase();
}

export function parseArgs(argv) {
  const options = {
    distPath: DEFAULT_DIST_PATH,
    previousOrigin: null,
    bootstrap: false,
    commitSha: null,
    maxAgeHours: DEFAULT_MAX_AGE_HOURS,
    maxGenerations: DEFAULT_MAX_GENERATIONS,
    maxTotalAssets: DEFAULT_MAX_TOTAL_ASSETS,
    maxDeploymentFiles: DEFAULT_MAX_DEPLOYMENT_FILES,
    maxRetainedBytes: DEFAULT_MAX_RETAINED_BYTES,
    maxAssetBytes: DEFAULT_MAX_ASSET_BYTES,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--":
        break;
      case "--dist":
        options.distPath = resolveFromCwd(valueAfter(argv, index, arg));
        index += 1;
        break;
      case "--previous-origin":
        options.previousOrigin = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "--commit-sha":
        options.commitSha = validateCommitSha(
          valueAfter(argv, index, arg),
          arg,
        );
        index += 1;
        break;
      case "--max-age-hours":
        options.maxAgeHours = parsePositiveIntegerOption(
          valueAfter(argv, index, arg),
          arg,
        );
        index += 1;
        break;
      case "--max-generations":
        options.maxGenerations = parsePositiveIntegerOption(
          valueAfter(argv, index, arg),
          arg,
        );
        index += 1;
        break;
      case "--max-total-assets":
        options.maxTotalAssets = parsePositiveIntegerOption(
          valueAfter(argv, index, arg),
          arg,
        );
        index += 1;
        break;
      case "--max-deployment-files":
        options.maxDeploymentFiles = parsePositiveIntegerOption(
          valueAfter(argv, index, arg),
          arg,
        );
        index += 1;
        break;
      case "--max-retained-bytes":
        options.maxRetainedBytes = parsePositiveIntegerOption(
          valueAfter(argv, index, arg),
          arg,
        );
        index += 1;
        break;
      case "--max-asset-bytes":
        options.maxAssetBytes = parsePositiveIntegerOption(
          valueAfter(argv, index, arg),
          arg,
        );
        index += 1;
        break;
      case "--bootstrap":
        options.bootstrap = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.help && !options.previousOrigin) {
    throw new Error("--previous-origin is required");
  }
  if (options.previousOrigin) {
    const url = new URL(options.previousOrigin);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("--previous-origin must use http or https");
    }
    options.previousOrigin = url.toString();
  }

  return options;
}

function printUsage() {
  console.log(`Usage: node retain-previous-asset-generation.mjs [options]

Copy prior hosted builds' content-addressed runtime assets into a fresh
remote build within bounded retention limits, write assets/404.html, and
publish a schemaVersion 3 asset-generation.json manifest.

Options:
  --dist <path>                  Remote build output (default: dist-remote)
  --previous-origin <url>        Currently deployed site or immutable deploy URL
  --commit-sha <sha>             Optional commit SHA recorded in manifest
  --max-age-hours <hours>        Retention age window (default: ${DEFAULT_MAX_AGE_HOURS})
  --max-generations <count>      Max retained prior generations (default: ${DEFAULT_MAX_GENERATIONS})
  --max-total-assets <count>     Max runtime assets in manifest (default: ${DEFAULT_MAX_TOTAL_ASSETS})
  --max-deployment-files <count> Max total files in dist output (default: ${DEFAULT_MAX_DEPLOYMENT_FILES})
  --max-retained-bytes <bytes>   Max retained byte budget (default: ${DEFAULT_MAX_RETAINED_BYTES})
  --max-asset-bytes <bytes>      Max single asset byte size (default: ${DEFAULT_MAX_ASSET_BYTES})
  --bootstrap                    Confirm the origin has no prior manifest
  --help                         Show this help
`);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const ASSET_CONTENT_TYPES = new Map([
  [".avif", "image/avif"],
  [".css", "text/css"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "application/javascript"],
  [".json", "application/json"],
  [".mjs", "application/javascript"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".ogg", "audio/ogg"],
  [".otf", "font/otf"],
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".ttf", "font/ttf"],
  [".wasm", "application/wasm"],
  [".wav", "audio/wav"],
  [".webm", "video/webm"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

function assetContentType(assetPath) {
  const contentType = ASSET_CONTENT_TYPES.get(extname(assetPath).toLowerCase());
  if (!contentType) {
    throw new Error(`Asset has no declared media type: ${assetPath}`);
  }
  return contentType;
}

function canonicalContentType(value) {
  const mediaType = value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mediaType === "text/javascript" ||
    mediaType === "application/x-javascript"
  ) {
    return "application/javascript";
  }
  return mediaType;
}

function validateAssetPath(assetPath, label) {
  if (
    typeof assetPath !== "string" ||
    !assetPath.startsWith("assets/") ||
    assetPath.includes("\\") ||
    assetPath.includes("?") ||
    assetPath.includes("#")
  ) {
    throw new Error(`${label} is not a safe assets/ path`);
  }

  const segments = assetPath.split("/");
  if (
    segments.length < 2 ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new Error(`${label} is not a normalized asset path`);
  }
  if (assetPath === ASSETS_NOT_FOUND_PATH) {
    throw new Error(
      `${label} cannot reference reserved ${ASSETS_NOT_FOUND_PATH}`,
    );
  }
  return assetPath;
}

function validateAssetMetadata(
  asset,
  label,
  maxAssetBytes = DEFAULT_MAX_ASSET_BYTES,
) {
  if (!isRecord(asset)) {
    throw new Error(`${label} must contain asset metadata`);
  }
  const path = validateAssetPath(asset.path, label);
  if (!Number.isSafeInteger(asset.size) || asset.size < 0) {
    throw new Error(`${label}.size must be a non-negative integer`);
  }
  if (asset.size > maxAssetBytes) {
    throw new Error(
      `${label}.size (${asset.size}) exceeds maxAssetBytes (${maxAssetBytes})`,
    );
  }
  if (
    typeof asset.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(asset.sha256)
  ) {
    throw new Error(`${label}.sha256 must be a SHA-256 digest`);
  }
  if (
    typeof asset.contentType !== "string" ||
    !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(asset.contentType)
  ) {
    throw new Error(`${label}.contentType must be a media type`);
  }
  const expectedContentType = assetContentType(path);
  if (canonicalContentType(asset.contentType) !== expectedContentType) {
    throw new Error(
      `${label}.contentType (${asset.contentType}) does not match path media type (${expectedContentType})`,
    );
  }
  return {
    path,
    size: asset.size,
    sha256: asset.sha256,
    contentType: expectedContentType,
  };
}

function validateIsoTimestamp(value, label) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} must be a valid ISO-8601 timestamp`);
  }
  return new Date(Date.parse(value)).toISOString();
}

export function validateAssetGenerationManifest(
  value,
  {
    maxTotalAssets = DEFAULT_MAX_TOTAL_ASSETS,
    maxAssetBytes = DEFAULT_MAX_ASSET_BYTES,
  } = {},
) {
  if (
    !isRecord(value) ||
    (value.schemaVersion !== 1 &&
      value.schemaVersion !== 2 &&
      value.schemaVersion !== 3)
  ) {
    throw new Error("Asset manifest must have schemaVersion 1, 2, or 3");
  }
  if (!Array.isArray(value.assets)) {
    throw new Error("Asset manifest assets must be an array");
  }

  if (value.schemaVersion === 1) {
    if (value.assets.length > maxTotalAssets) {
      throw new Error(`Asset manifest exceeds ${maxTotalAssets} entries`);
    }
    const assets = value.assets.map((asset, index) => {
      const path = validateAssetPath(asset, `assets[${index}]`);
      assetContentType(path);
      return path;
    });
    if (new Set(assets).size !== assets.length) {
      throw new Error("Asset manifest contains duplicate paths");
    }
    return { schemaVersion: 1, assets };
  }

  if (value.schemaVersion === 2) {
    if (value.assets.length > maxTotalAssets) {
      throw new Error(`Asset manifest exceeds ${maxTotalAssets} entries`);
    }
    const assets = value.assets.map((asset, index) =>
      validateAssetMetadata(asset, `assets[${index}]`, maxAssetBytes),
    );
    const paths = assets.map((asset) => asset.path);
    if (new Set(paths).size !== paths.length) {
      throw new Error("Asset manifest contains duplicate paths");
    }
    return { schemaVersion: 2, assets };
  }

  const generatedAt = validateIsoTimestamp(value.generatedAt, "generatedAt");
  const commitSha =
    value.commitSha === undefined
      ? undefined
      : validateCommitSha(value.commitSha, "commitSha");
  if (!Array.isArray(value.retainedGenerations)) {
    throw new Error("Asset manifest retainedGenerations must be an array");
  }

  const seenPaths = new Set();
  const assets = value.assets.map((asset, index) => {
    const validated = validateAssetMetadata(
      asset,
      `assets[${index}]`,
      maxAssetBytes,
    );
    if (seenPaths.has(validated.path)) {
      throw new Error("Asset manifest contains duplicate paths");
    }
    seenPaths.add(validated.path);
    return validated;
  });

  let previousTimestampMs = Date.parse(generatedAt);
  const retainedGenerations = value.retainedGenerations.map(
    (generation, generationIndex) => {
      if (!isRecord(generation)) {
        throw new Error(
          `retainedGenerations[${generationIndex}] must be an object`,
        );
      }
      const genAt = validateIsoTimestamp(
        generation.generatedAt,
        `retainedGenerations[${generationIndex}].generatedAt`,
      );
      const genMs = Date.parse(genAt);
      if (genMs > previousTimestampMs) {
        throw new Error(
          `retainedGenerations[${generationIndex}].generatedAt (${genAt}) must not be newer than the preceding generation`,
        );
      }
      previousTimestampMs = genMs;
      if (!Array.isArray(generation.assets)) {
        throw new Error(
          `retainedGenerations[${generationIndex}].assets must be an array`,
        );
      }
      const genAssets = generation.assets.map((asset, assetIndex) => {
        const validated = validateAssetMetadata(
          asset,
          `retainedGenerations[${generationIndex}].assets[${assetIndex}]`,
          maxAssetBytes,
        );
        if (seenPaths.has(validated.path)) {
          throw new Error(
            `Asset manifest contains duplicate path across generations: ${validated.path}`,
          );
        }
        seenPaths.add(validated.path);
        return validated;
      });
      return { generatedAt: genAt, assets: genAssets };
    },
  );

  if (seenPaths.size > maxTotalAssets) {
    throw new Error(`Asset manifest exceeds ${maxTotalAssets} entries`);
  }

  return {
    schemaVersion: 3,
    generatedAt,
    ...(commitSha ? { commitSha } : {}),
    assets,
    retainedGenerations,
  };
}

async function describeAsset(filePath, assetPath, maxAssetBytes) {
  const bytes = await readFile(filePath);
  if (bytes.byteLength > maxAssetBytes) {
    throw new Error(
      `Current asset ${assetPath} (${bytes.byteLength} bytes) exceeds maxAssetBytes (${maxAssetBytes})`,
    );
  }
  return {
    path: assetPath,
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    contentType: assetContentType(assetPath),
  };
}

async function collectAssetFiles(directory, distPath, assets, maxAssetBytes) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectAssetFiles(entryPath, distPath, assets, maxAssetBytes);
      continue;
    }
    if (!entry.isFile() || entry.name.endsWith(".map")) continue;
    const assetPath = relative(distPath, entryPath).split(sep).join("/");
    if (assetPath === ASSETS_NOT_FOUND_PATH) continue;
    assets.push(await describeAsset(entryPath, assetPath, maxAssetBytes));
  }
}

async function countAllFiles(directory) {
  let count = 0;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      count += await countAllFiles(entryPath);
    } else if (entry.isFile()) {
      count += 1;
    }
  }
  return count;
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function collectCurrentAssetGeneration(
  distPath,
  {
    now = new Date(),
    commitSha = /** @type {string | null} */ (null),
    maxTotalAssets = DEFAULT_MAX_TOTAL_ASSETS,
    maxAssetBytes = DEFAULT_MAX_ASSET_BYTES,
  } = {},
) {
  const assets = [];
  await collectAssetFiles(
    join(distPath, "assets"),
    distPath,
    assets,
    maxAssetBytes,
  );
  assets.sort((left, right) => left.path.localeCompare(right.path));
  return validateAssetGenerationManifest(
    {
      schemaVersion: 3,
      generatedAt: now.toISOString(),
      ...(commitSha ? { commitSha: validateCommitSha(commitSha) } : {}),
      assets,
      retainedGenerations: [],
    },
    { maxTotalAssets, maxAssetBytes },
  );
}

export async function writeAssetsNotFoundPage(distPath) {
  const targetPath = join(resolve(distPath), ASSETS_NOT_FOUND_PATH);
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, ASSETS_NOT_FOUND_HTML, "utf8");
  return targetPath;
}

async function withAbortTimeout(timeoutMs, label, run) {
  const controller = new AbortController();
  const timeoutError = new Error(`${label} timed out after ${timeoutMs}ms`);
  let timedOut = false;
  let onTimeout = () => undefined;
  const timeoutPromise = new Promise((_, reject) => {
    onTimeout = () => reject(timeoutError);
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
    onTimeout();
  }, timeoutMs);
  try {
    return await Promise.race([run(controller.signal), timeoutPromise]);
  } catch (error) {
    if (timedOut) throw timeoutError;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readResponseBytesBounded(response, maxBytes, label, signal) {
  const headerLength = response.headers?.get?.("content-length");
  if (headerLength && /^\d+$/u.test(headerLength)) {
    const declared = Number.parseInt(headerLength, 10);
    if (declared > maxBytes) {
      throw new Error(
        `${label} declared size (${declared}) exceeds limit (${maxBytes})`,
      );
    }
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(
        `${label} size (${bytes.byteLength}) exceeds limit (${maxBytes})`,
      );
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const abortReader = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  if (signal?.aborted) {
    abortReader();
    throw signal.reason ?? new Error(`${label} aborted`);
  }
  signal?.addEventListener("abort", abortReader, { once: true });
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`${label} size exceeds limit (${maxBytes})`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    signal?.removeEventListener("abort", abortReader);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function readPreviousManifest(
  previousOrigin,
  fetchImpl,
  bootstrap,
  { fetchTimeoutMs },
) {
  const manifestUrl = new URL(MANIFEST_FILE, previousOrigin);
  return withAbortTimeout(
    fetchTimeoutMs,
    "Previous asset manifest",
    async (signal) => {
      const response = await fetchImpl(manifestUrl, {
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal,
      });

      if (response.status === 404) {
        if (bootstrap) return null;
        throw new Error(
          "Previous asset manifest is missing; --bootstrap is required only for a verified first rollout",
        );
      }
      if (response.status !== 200) {
        throw new Error(
          `Previous asset manifest request failed: ${response.status} ${response.statusText}`,
        );
      }
      const contentType = canonicalContentType(
        response.headers.get("content-type"),
      );
      if (contentType !== "application/json") {
        if (bootstrap && contentType === "text/html") return null;
        throw new Error(
          `Previous asset manifest returned ${contentType || "no content type"}`,
        );
      }

      const rawBytes = await readResponseBytesBounded(
        response,
        MAX_MANIFEST_BYTES,
        "Previous asset manifest",
        signal,
      );
      return validateAssetGenerationManifest(
        JSON.parse(rawBytes.toString("utf8")),
        {
          maxTotalAssets: MAX_INPUT_MANIFEST_ASSETS,
          maxAssetBytes: MAX_INPUT_ASSET_BYTES,
        },
      );
    },
  );
}

function assertCompatibleMetadata(existing, incoming) {
  if (
    existing.size !== incoming.size ||
    existing.sha256 !== incoming.sha256 ||
    canonicalContentType(existing.contentType) !==
      canonicalContentType(incoming.contentType)
  ) {
    throw new Error(
      `Conflicting immutable asset metadata for ${incoming.path}: existing (${existing.size}B ${existing.sha256.slice(0, 12)} ${existing.contentType}) !== prior (${incoming.size}B ${incoming.sha256.slice(0, 12)} ${incoming.contentType})`,
    );
  }
}

function buildCandidateGenerations(previous, nowIso) {
  if (!previous) return [];
  if (previous.schemaVersion === 1) {
    return [
      {
        generatedAt: nowIso,
        assets: previous.assets,
        isLegacyV1: true,
      },
    ];
  }
  if (previous.schemaVersion === 2) {
    return [
      {
        generatedAt: nowIso,
        assets: previous.assets,
        isLegacyV1: false,
      },
    ];
  }
  return [
    {
      generatedAt: previous.generatedAt,
      assets: previous.assets,
      isLegacyV1: false,
    },
    ...previous.retainedGenerations.map((generation) => ({
      generatedAt: generation.generatedAt,
      assets: generation.assets,
      isLegacyV1: false,
    })),
  ];
}

async function fetchAndVerifyPreviousAsset({
  asset,
  previousOrigin,
  fetchImpl,
  maxAssetBytes,
  fetchTimeoutMs,
}) {
  const assetPath = typeof asset === "string" ? asset : asset.path;
  return withAbortTimeout(
    fetchTimeoutMs,
    `Previous asset ${assetPath}`,
    async (signal) => {
      const response = await fetchImpl(new URL(assetPath, previousOrigin), {
        cache: "no-store",
        signal,
      });
      if (response.status !== 200) {
        throw new Error(
          `Previous asset request failed for ${assetPath}: ${response.status} ${response.statusText}`,
        );
      }

      const expectedContentType =
        typeof asset === "string"
          ? assetContentType(assetPath)
          : asset.contentType;
      const responseContentType = canonicalContentType(
        response.headers.get("content-type"),
      );
      if (responseContentType !== expectedContentType) {
        throw new Error(
          `Previous asset type mismatch for ${assetPath}: expected ${expectedContentType}, received ${responseContentType || "none"}`,
        );
      }

      const bytes = await readResponseBytesBounded(
        response,
        maxAssetBytes,
        `Previous asset ${assetPath}`,
        signal,
      );
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (typeof asset !== "string") {
        if (bytes.byteLength !== asset.size) {
          throw new Error(
            `Previous asset size mismatch for ${assetPath}: expected ${asset.size}, received ${bytes.byteLength}`,
          );
        }
        if (digest !== asset.sha256) {
          throw new Error(`Previous asset SHA-256 mismatch for ${assetPath}`);
        }
      }

      return {
        bytes,
        metadata: {
          path: assetPath,
          size: bytes.byteLength,
          sha256: digest,
          contentType: expectedContentType,
        },
      };
    },
  );
}

async function stagePreviousAsset({
  asset,
  stagePath,
  distPath,
  previousOrigin,
  fetchImpl,
  maxAssetBytes,
  fetchTimeoutMs,
}) {
  const assetPath = typeof asset === "string" ? asset : asset.path;
  const targetPath = resolve(distPath, assetPath);
  const relativeTarget = relative(resolve(distPath), targetPath);
  if (
    !relativeTarget ||
    relativeTarget.startsWith("..") ||
    isAbsolute(relativeTarget)
  ) {
    throw new Error(`Refusing asset path outside build output: ${assetPath}`);
  }

  const { bytes, metadata } = await fetchAndVerifyPreviousAsset({
    asset,
    previousOrigin,
    fetchImpl,
    maxAssetBytes,
    fetchTimeoutMs,
  });

  const stagedTargetPath = resolve(stagePath, relativeTarget);
  await mkdir(dirname(stagedTargetPath), { recursive: true });
  await writeFile(stagedTargetPath, bytes);
  return { metadata, stagedTargetPath, targetPath };
}

async function runWithConcurrencySettled(items, work) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError = null;
  async function worker() {
    while (nextIndex < items.length) {
      if (firstError) return;
      const currentIndex = nextIndex;
      nextIndex += 1;
      try {
        results[currentIndex] = await work(items[currentIndex]);
      } catch (error) {
        if (!firstError) firstError = error;
        return;
      }
    }
  }
  await Promise.allSettled(
    Array.from({ length: Math.min(COPY_CONCURRENCY, items.length) }, worker),
  );
  if (firstError) throw firstError;
  return results;
}

export async function retainPreviousAssetGeneration({
  distPath,
  previousOrigin,
  bootstrap = false,
  commitSha = /** @type {string | null} */ (null),
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  maxGenerations = DEFAULT_MAX_GENERATIONS,
  maxTotalAssets = DEFAULT_MAX_TOTAL_ASSETS,
  maxDeploymentFiles = DEFAULT_MAX_DEPLOYMENT_FILES,
  maxRetainedBytes = DEFAULT_MAX_RETAINED_BYTES,
  maxAssetBytes = DEFAULT_MAX_ASSET_BYTES,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = new Date(),
  fetchImpl = fetch,
}) {
  const resolvedDistPath = resolve(distPath);
  const manifestPath = join(resolvedDistPath, MANIFEST_FILE);
  const markerPath = join(resolvedDistPath, IN_PROGRESS_MARKER);
  // Acquire the exclusive preparation marker BEFORE checking/scanning distPath
  // so two concurrent invocations cannot race past freshness checks, and any
  // failed run leaves distPath unusable until rebuilt fresh.
  try {
    const markerHandle = await open(markerPath, "wx");
    await markerHandle.close();
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      throw new Error(
        `Refusing to run on a non-fresh build output: ${IN_PROGRESS_MARKER} already exists in ${resolvedDistPath}`,
      );
    }
    throw error;
  }
  if (await fileExists(manifestPath)) {
    await rm(markerPath, { force: true });
    throw new Error(
      `Refusing to run on a non-fresh build output: ${MANIFEST_FILE} already exists in ${resolvedDistPath}`,
    );
  }

  const current = await collectCurrentAssetGeneration(resolvedDistPath, {
    now,
    commitSha,
    maxTotalAssets,
    maxAssetBytes,
  });

  const existingNotFound = await fileExists(
    join(resolvedDistPath, ASSETS_NOT_FOUND_PATH),
  );
  // Count existing files excluding our own transient preparation marker, plus
  // the manifest and assets/404.html that will be written on completion.
  const baseDeploymentFileCount =
    (await countAllFiles(resolvedDistPath)) -
    1 +
    1 +
    (existingNotFound ? 0 : 1);
  if (baseDeploymentFileCount > maxDeploymentFiles) {
    throw new Error(
      `Current build requires ${baseDeploymentFileCount} deployment files, exceeding maxDeploymentFiles (${maxDeploymentFiles})`,
    );
  }

  const previous = await readPreviousManifest(
    previousOrigin,
    fetchImpl,
    bootstrap,
    { fetchTimeoutMs },
  );
  if (bootstrap && previous) {
    throw new Error(
      "--bootstrap was supplied but a previous asset manifest exists; remove the one-time flag",
    );
  }

  const nowMs = now.getTime();
  const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
  const currentByPath = new Map(
    current.assets.map((asset) => [asset.path, asset]),
  );
  const candidates = buildCandidateGenerations(previous, now.toISOString());

  // Validate immutable path consistency across the entire live manifest before
  // pruning, so dropping an older generation can never hide a reused path whose
  // bytes changed. For legacy v1 path-only manifests (which lack historical
  // digests), verify still-served overlapping paths against current bytes.
  const allKnownByPath = new Map(currentByPath);
  const v1OverlapPaths = [];
  for (const candidate of candidates) {
    for (const asset of candidate.assets) {
      const assetPath = typeof asset === "string" ? asset : asset.path;
      const existing = allKnownByPath.get(assetPath);
      if (existing) {
        if (typeof asset === "string") {
          v1OverlapPaths.push(assetPath);
        } else {
          assertCompatibleMetadata(existing, asset);
        }
      } else if (typeof asset !== "string") {
        allKnownByPath.set(assetPath, asset);
      }
    }
  }
  if (v1OverlapPaths.length > 0) {
    await runWithConcurrencySettled(v1OverlapPaths, async (assetPath) => {
      const expected = currentByPath.get(assetPath);
      if (!expected) return;
      const { metadata } = await fetchAndVerifyPreviousAsset({
        asset: assetPath,
        previousOrigin,
        fetchImpl,
        maxAssetBytes: Math.max(maxAssetBytes, expected.size),
        fetchTimeoutMs,
      });
      assertCompatibleMetadata(expected, metadata);
    });
  }

  const selectedKnownPaths = new Set(currentByPath.keys());
  let totalDeploymentFiles = baseDeploymentFileCount;
  let totalManifestAssets = current.assets.length;
  let totalRetainedBytes = 0;
  let nonEmptyGenerationCount = 0;
  const acceptedGenerations = [];
  let prunedGenerationCount = 0;

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const isImmediatePredecessor = index === 0;
    const deltaAssets = [];

    for (const asset of candidate.assets) {
      const assetPath = typeof asset === "string" ? asset : asset.path;
      if (selectedKnownPaths.has(assetPath)) continue;
      deltaAssets.push(asset);
    }

    const deltaAssetCount = deltaAssets.length;
    const deltaBytes = deltaAssets.reduce(
      (sum, asset) => sum + (typeof asset === "string" ? 0 : asset.size),
      0,
    );
    const hasOversizedAsset = deltaAssets.some(
      (asset) => typeof asset !== "string" && asset.size > maxAssetBytes,
    );

    if (isImmediatePredecessor) {
      if (hasOversizedAsset) {
        throw new Error(
          `Mandatory previous generation contains an asset exceeding maxAssetBytes (${maxAssetBytes})`,
        );
      }
      if (totalDeploymentFiles + deltaAssetCount > maxDeploymentFiles) {
        throw new Error(
          `Mandatory previous generation requires ${totalDeploymentFiles + deltaAssetCount} deployment files, exceeding maxDeploymentFiles (${maxDeploymentFiles})`,
        );
      }
      if (totalManifestAssets + deltaAssetCount > maxTotalAssets) {
        throw new Error(
          `Mandatory previous generation requires ${totalManifestAssets + deltaAssetCount} manifest assets, exceeding maxTotalAssets (${maxTotalAssets})`,
        );
      }
      if (totalRetainedBytes + deltaBytes > maxRetainedBytes) {
        throw new Error(
          `Mandatory previous generation requires ${totalRetainedBytes + deltaBytes} retained bytes, exceeding maxRetainedBytes (${maxRetainedBytes})`,
        );
      }
    } else {
      const generationMs = Date.parse(candidate.generatedAt);
      const ageExceeded = nowMs - generationMs > maxAgeMs;
      const wouldAddGeneration = deltaAssetCount > 0 ? 1 : 0;
      const countExceeded =
        nonEmptyGenerationCount + wouldAddGeneration > maxGenerations;
      const filesExceeded =
        totalDeploymentFiles + deltaAssetCount > maxDeploymentFiles;
      const assetsExceeded =
        totalManifestAssets + deltaAssetCount > maxTotalAssets;
      const bytesExceeded = totalRetainedBytes + deltaBytes > maxRetainedBytes;
      if (
        hasOversizedAsset ||
        ageExceeded ||
        countExceeded ||
        filesExceeded ||
        assetsExceeded ||
        bytesExceeded
      ) {
        prunedGenerationCount = candidates.length - index;
        break;
      }
    }

    for (const asset of deltaAssets) {
      selectedKnownPaths.add(typeof asset === "string" ? asset : asset.path);
    }
    totalDeploymentFiles += deltaAssetCount;
    totalManifestAssets += deltaAssetCount;
    totalRetainedBytes += deltaBytes;
    if (deltaAssetCount > 0) {
      nonEmptyGenerationCount += 1;
      acceptedGenerations.push({
        generatedAt: candidate.generatedAt,
        isLegacyV1: candidate.isLegacyV1,
        assets: deltaAssets,
      });
    }
  }

  // Stage all downloads outside distPath first, then copy verified files into
  // distPath only after every check passes, finally writing the manifest and
  // clearing the exclusive preparation marker.
  const stagePath = await mkdtemp(join(tmpdir(), "ya-asset-stage-"));
  try {
    const stagedFiles = [];
    const retainedGenerations = [];
    let actualRetainedBytes = 0;
    let actualRetainedAssets = 0;

    for (const generation of acceptedGenerations) {
      const staged = await runWithConcurrencySettled(
        generation.assets,
        (asset) =>
          stagePreviousAsset({
            asset,
            stagePath,
            distPath: resolvedDistPath,
            previousOrigin,
            fetchImpl,
            maxAssetBytes,
            fetchTimeoutMs,
          }),
      );
      staged.sort((left, right) =>
        left.metadata.path.localeCompare(right.metadata.path),
      );
      const copiedBytes = staged.reduce(
        (sum, item) => sum + item.metadata.size,
        0,
      );
      actualRetainedBytes += copiedBytes;
      actualRetainedAssets += staged.length;
      if (actualRetainedBytes > maxRetainedBytes) {
        throw new Error(
          `Retained assets (${actualRetainedBytes} bytes) exceed maxRetainedBytes (${maxRetainedBytes})`,
        );
      }
      stagedFiles.push(...staged);
      retainedGenerations.push({
        generatedAt: generation.generatedAt,
        assets: staged.map((item) => item.metadata),
      });
    }

    const nextManifest = validateAssetGenerationManifest(
      {
        schemaVersion: 3,
        generatedAt: current.generatedAt,
        ...(current.commitSha ? { commitSha: current.commitSha } : {}),
        assets: current.assets,
        retainedGenerations,
      },
      { maxTotalAssets, maxAssetBytes },
    );

    await runWithConcurrencySettled(stagedFiles, async (item) => {
      await mkdir(dirname(item.targetPath), { recursive: true });
      await copyFile(item.stagedTargetPath, item.targetPath);
    });

    await writeAssetsNotFoundPage(resolvedDistPath);
    await writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`);
    await rm(markerPath, { force: true });

    return {
      currentAssetCount: current.assets.length,
      retainedAssetCount: actualRetainedAssets,
      retainedGenerationCount: retainedGenerations.length,
      prunedGenerationCount,
      retainedBytes: actualRetainedBytes,
      deploymentFileCount: totalDeploymentFiles,
      previousManifestFound: previous !== null,
    };
  } finally {
    await rm(stagePath, { recursive: true, force: true });
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  const result = await retainPreviousAssetGeneration(options);
  console.log(
    `[asset-generation] current=${result.currentAssetCount} retained=${result.retainedAssetCount} generations=${result.retainedGenerationCount} pruned=${result.prunedGenerationCount} retainedBytes=${result.retainedBytes} totalFiles=${result.deploymentFileCount} previous=${result.previousManifestFound ? "found" : "not-found"}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
