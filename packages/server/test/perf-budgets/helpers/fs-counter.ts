import fs, { type PathLike } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface FsCounterSnapshot {
  open: number;
  stat: number;
  lstat: number;
  /** Directory enumerations, by `readdir` or `opendir`. */
  readdir: number;
  readFile: number;
  read: number;
  bytesRead: number;
}

export interface FsCounterOptions {
  /** Root directory (or directories) to attribute filesystem calls to. */
  root: string | readonly string[];
}

export interface FsCounterHandle {
  snapshot(): FsCounterSnapshot;
  reset(): void;
}

interface ScopeState {
  active: boolean;
  roots: readonly string[];
  counts: FsCounterSnapshot;
  trackedFds: Set<number>;
  trackedHandles: Set<fsp.FileHandle>;
}

interface HandleRecord {
  scopes: Set<ScopeState>;
  origRead: fsp.FileHandle["read"];
  origReadv: fsp.FileHandle["readv"];
  origReadFile: fsp.FileHandle["readFile"];
  origStat: fsp.FileHandle["stat"];
}

interface PristineOriginals {
  fspStat: typeof fsp.stat;
  fspLstat: typeof fsp.lstat;
  fspReaddir: typeof fsp.readdir;
  fspOpendir: typeof fsp.opendir;
  fspReadFile: typeof fsp.readFile;
  fspOpen: typeof fsp.open;
  fsStatSync: typeof fs.statSync;
  fsLstatSync: typeof fs.lstatSync;
  fsReaddirSync: typeof fs.readdirSync;
  fsReadFileSync: typeof fs.readFileSync;
  fsReadFile: typeof fs.readFile;
  fsOpenSync: typeof fs.openSync;
  fsReadSync: typeof fs.readSync;
  fsFstatSync: typeof fs.fstatSync;
  fsCloseSync: typeof fs.closeSync;
  fsClose: typeof fs.close;
  fsCreateReadStream: typeof fs.createReadStream;
  fsRealpathSync: typeof fs.realpathSync;
}

const activeScopes = new Set<ScopeState>();
const wrappedHandles = new WeakMap<fsp.FileHandle, HandleRecord>();
let pristine: PristineOriginals | null = null;
// Node's `fs.readFileSync(path)` calls `fs.openSync`, `fs.fstatSync`,
// `fs.readSync`, and `fs.closeSync` internally. Track a per-call-stack raw
// byte accumulator so inner calls are not double-counted while text-encoded
// `readFileSync` still observes the exact raw bytes read from the OS.
const syncReadFileBytesStack: number[] = [];

function emptyCounts(): FsCounterSnapshot {
  return {
    open: 0,
    stat: 0,
    lstat: 0,
    readdir: 0,
    readFile: 0,
    read: 0,
    bytesRead: 0,
  };
}

function realpathFallback(
  rawPath: string,
  realpathSyncFn: typeof fs.realpathSync,
): string {
  const resolved = path.resolve(rawPath);
  try {
    return realpathSyncFn(resolved);
  } catch {
    // Target may not exist yet (or be a dangling symlink): canonicalize the
    // nearest existing ancestor so symlinked parent directories still match.
    const suffix: string[] = [];
    let cursor = resolved;
    for (;;) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
      try {
        return path.join(realpathSyncFn(cursor), ...suffix);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function pathLikeToString(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (input instanceof URL) {
    try {
      return fileURLToPath(input);
    } catch {
      return undefined;
    }
  }
  if (Buffer.isBuffer(input)) return input.toString("utf8");
  return undefined;
}

function pathMatchesRoots(
  candidate: string,
  roots: readonly string[],
): boolean {
  for (const root of roots) {
    if (candidate === root) return true;
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (candidate.startsWith(prefix)) return true;
  }
  return false;
}

function matchesScope(
  target: unknown,
  scope: ScopeState,
  realpathSyncFn: typeof fs.realpathSync,
): boolean {
  if (!scope.active) return false;
  const raw = pathLikeToString(target);
  if (!raw) return false;
  const resolved = path.resolve(raw);
  if (pathMatchesRoots(resolved, scope.roots)) return true;
  const canonical = realpathFallback(resolved, realpathSyncFn);
  return canonical !== resolved && pathMatchesRoots(canonical, scope.roots);
}

function extractEncoding(options: unknown): BufferEncoding | undefined {
  if (typeof options === "string") {
    return Buffer.isEncoding(options) ? (options as BufferEncoding) : undefined;
  }
  if (
    options &&
    typeof options === "object" &&
    "encoding" in options &&
    typeof (options as { encoding?: unknown }).encoding === "string"
  ) {
    const enc = (options as { encoding: string }).encoding;
    return Buffer.isEncoding(enc) ? (enc as BufferEncoding) : undefined;
  }
  return undefined;
}

function stripEncodingOption(options: unknown): unknown {
  if (typeof options === "string") return undefined;
  if (options && typeof options === "object" && "encoding" in options) {
    return { ...(options as Record<string, unknown>), encoding: null };
  }
  return options;
}

function payloadByteLength(value: unknown, encoding?: BufferEncoding): number {
  if (Buffer.isBuffer(value)) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof value === "string") {
    return Buffer.byteLength(value, encoding ?? "utf8");
  }
  return 0;
}

function restoreHandleIfUnused(handle: fsp.FileHandle): void {
  const record = wrappedHandles.get(handle);
  if (!record || record.scopes.size > 0) return;
  const mutable = handle as unknown as Record<string, unknown>;
  mutable.read = record.origRead;
  mutable.readv = record.origReadv;
  mutable.readFile = record.origReadFile;
  mutable.stat = record.origStat;
  wrappedHandles.delete(handle);
}

function attachHandleToScopes(
  handle: fsp.FileHandle,
  matchingScopes: readonly ScopeState[],
): void {
  if (matchingScopes.length === 0) return;
  let record = wrappedHandles.get(handle);
  if (!record) {
    record = {
      scopes: new Set<ScopeState>(),
      origRead: handle.read,
      origReadv: handle.readv,
      origReadFile: handle.readFile,
      origStat: handle.stat,
    };
    wrappedHandles.set(handle, record);

    const activeRecord = record;
    const mutable = handle as unknown as Record<string, unknown>;

    mutable.read = async function (...readArgs: unknown[]) {
      const result = await (
        activeRecord.origRead as (...a: unknown[]) => Promise<{
          bytesRead: number;
        }>
      ).apply(this, readArgs);
      const bytes = result?.bytesRead ?? 0;
      for (const scope of activeRecord.scopes) {
        if (!scope.active) continue;
        scope.counts.read += 1;
        scope.counts.bytesRead += bytes;
      }
      return result;
    };

    mutable.readv = async function (...readArgs: unknown[]) {
      const result = await (
        activeRecord.origReadv as (...a: unknown[]) => Promise<{
          bytesRead: number;
        }>
      ).apply(this, readArgs);
      const bytes = result?.bytesRead ?? 0;
      for (const scope of activeRecord.scopes) {
        if (!scope.active) continue;
        scope.counts.read += 1;
        scope.counts.bytesRead += bytes;
      }
      return result;
    };

    mutable.readFile = async function (...readArgs: unknown[]) {
      const encoding = extractEncoding(readArgs[0]);
      if (encoding) {
        const rawArgs = [
          stripEncodingOption(readArgs[0]),
          ...readArgs.slice(1),
        ];
        const rawResult = await (
          activeRecord.origReadFile as (...a: unknown[]) => Promise<unknown>
        ).apply(this, rawArgs);
        const bytes = payloadByteLength(rawResult);
        for (const scope of activeRecord.scopes) {
          if (!scope.active) continue;
          scope.counts.readFile += 1;
          scope.counts.bytesRead += bytes;
        }
        return Buffer.isBuffer(rawResult)
          ? rawResult.toString(encoding)
          : rawResult;
      }
      const result = await (
        activeRecord.origReadFile as (...a: unknown[]) => Promise<unknown>
      ).apply(this, readArgs);
      const bytes = payloadByteLength(result);
      for (const scope of activeRecord.scopes) {
        if (!scope.active) continue;
        scope.counts.readFile += 1;
        scope.counts.bytesRead += bytes;
      }
      return result;
    };

    mutable.stat = async function (...statArgs: unknown[]) {
      for (const scope of activeRecord.scopes) {
        if (!scope.active) continue;
        scope.counts.stat += 1;
      }
      return (
        activeRecord.origStat as (...a: unknown[]) => Promise<unknown>
      ).apply(this, statArgs);
    };
  }

  for (const scope of matchingScopes) {
    record.scopes.add(scope);
    scope.trackedHandles.add(handle);
  }
}

/**
 * Observe `fs.ReadStream` chunks passively via `stream.push` so the stream
 * never transitions into flowing mode prematurely and delayed consumers still
 * receive every byte. Uses `stream.bytesRead` deltas so encoded streams count
 * exact raw bytes read from disk rather than decoded UTF-8 replacement bytes.
 */
function observeReadStream(
  stream: fs.ReadStream,
  matchingScopes: readonly ScopeState[],
  streamEncoding: BufferEncoding | undefined,
): void {
  if (matchingScopes.length === 0) return;
  let lastBytesRead = stream.bytesRead ?? 0;
  const origPush = stream.push;
  stream.push = function (chunk: unknown, encoding?: BufferEncoding) {
    const currentBytesRead =
      typeof this.bytesRead === "number" ? this.bytesRead : lastBytesRead;
    const rawDelta = currentBytesRead - lastBytesRead;
    if (rawDelta > 0) lastBytesRead = currentBytesRead;

    if (chunk !== null && chunk !== undefined) {
      const bytes =
        rawDelta > 0
          ? rawDelta
          : payloadByteLength(chunk, encoding ?? streamEncoding);
      for (const scope of matchingScopes) {
        if (!scope.active) continue;
        scope.counts.read += 1;
        scope.counts.bytesRead += bytes;
      }
    } else if (rawDelta > 0) {
      for (const scope of matchingScopes) {
        if (!scope.active) continue;
        scope.counts.bytesRead += rawDelta;
      }
    }
    return origPush.call(this, chunk, encoding);
  };
}

function installGlobalHooks(): void {
  if (pristine) return;
  const orig: PristineOriginals = {
    fspStat: fsp.stat,
    fspLstat: fsp.lstat,
    fspReaddir: fsp.readdir,
    fspOpendir: fsp.opendir,
    fspReadFile: fsp.readFile,
    fspOpen: fsp.open,
    fsStatSync: fs.statSync,
    fsLstatSync: fs.lstatSync,
    fsReaddirSync: fs.readdirSync,
    fsReadFileSync: fs.readFileSync,
    fsReadFile: fs.readFile,
    fsOpenSync: fs.openSync,
    fsReadSync: fs.readSync,
    fsFstatSync: fs.fstatSync,
    fsCloseSync: fs.closeSync,
    fsClose: fs.close,
    fsCreateReadStream: fs.createReadStream,
    fsRealpathSync: fs.realpathSync,
  };
  pristine = orig;

  const findMatchingScopes = (target: unknown): ScopeState[] => {
    const matched: ScopeState[] = [];
    for (const scope of activeScopes) {
      if (matchesScope(target, scope, orig.fsRealpathSync)) {
        matched.push(scope);
      }
    }
    return matched;
  };

  const mutableFsp = fsp as unknown as Record<string, unknown>;
  const mutableFs = fs as unknown as Record<string, unknown>;

  mutableFsp.stat = async function (target: PathLike, ...args: unknown[]) {
    for (const scope of findMatchingScopes(target)) scope.counts.stat += 1;
    return (orig.fspStat as (...a: unknown[]) => unknown).call(
      this,
      target,
      ...args,
    );
  };

  mutableFsp.lstat = async function (target: PathLike, ...args: unknown[]) {
    for (const scope of findMatchingScopes(target)) scope.counts.lstat += 1;
    return (orig.fspLstat as (...a: unknown[]) => unknown).call(
      this,
      target,
      ...args,
    );
  };

  mutableFsp.readdir = async function (target: PathLike, ...args: unknown[]) {
    for (const scope of findMatchingScopes(target)) scope.counts.readdir += 1;
    return (orig.fspReaddir as (...a: unknown[]) => unknown).call(
      this,
      target,
      ...args,
    );
  };

  mutableFsp.opendir = async function (target: PathLike, ...args: unknown[]) {
    for (const scope of findMatchingScopes(target)) scope.counts.readdir += 1;
    return (orig.fspOpendir as (...a: unknown[]) => unknown).call(
      this,
      target,
      ...args,
    );
  };

  mutableFsp.readFile = async function (
    target: PathLike | fsp.FileHandle,
    ...args: unknown[]
  ) {
    const matched = new Set<ScopeState>(findMatchingScopes(target));
    if (typeof target === "object" && target !== null) {
      for (const scope of activeScopes) {
        if (
          scope.active &&
          scope.trackedHandles.has(target as fsp.FileHandle)
        ) {
          matched.add(scope);
        }
      }
    }
    const encoding = matched.size > 0 ? extractEncoding(args[0]) : undefined;
    if (encoding) {
      const rawArgs = [stripEncodingOption(args[0]), ...args.slice(1)];
      const rawResult = await (
        orig.fspReadFile as (...a: unknown[]) => Promise<unknown>
      ).call(this, target, ...rawArgs);
      const bytes = payloadByteLength(rawResult);
      for (const scope of matched) {
        if (!scope.active) continue;
        scope.counts.readFile += 1;
        scope.counts.bytesRead += bytes;
      }
      return Buffer.isBuffer(rawResult)
        ? rawResult.toString(encoding)
        : rawResult;
    }
    const result = await (
      orig.fspReadFile as (...a: unknown[]) => unknown
    ).call(this, target, ...args);
    const bytes = payloadByteLength(result);
    for (const scope of matched) {
      if (!scope.active) continue;
      scope.counts.readFile += 1;
      scope.counts.bytesRead += bytes;
    }
    return result;
  };

  mutableFsp.open = async function (target: PathLike, ...args: unknown[]) {
    const matched = findMatchingScopes(target);
    for (const scope of matched) scope.counts.open += 1;
    const handle = (await (
      orig.fspOpen as (...a: unknown[]) => Promise<fsp.FileHandle>
    ).call(this, target, ...args)) as fsp.FileHandle;
    const stillActive = matched.filter((scope) => scope.active);
    attachHandleToScopes(handle, stillActive);
    return handle;
  };

  mutableFs.statSync = function (target: PathLike, ...args: unknown[]) {
    for (const scope of findMatchingScopes(target)) scope.counts.stat += 1;
    return (orig.fsStatSync as (...a: unknown[]) => unknown).call(
      this,
      target,
      ...args,
    );
  };

  mutableFs.lstatSync = function (target: PathLike, ...args: unknown[]) {
    for (const scope of findMatchingScopes(target)) scope.counts.lstat += 1;
    return (orig.fsLstatSync as (...a: unknown[]) => unknown).call(
      this,
      target,
      ...args,
    );
  };

  mutableFs.readdirSync = function (target: PathLike, ...args: unknown[]) {
    for (const scope of findMatchingScopes(target)) scope.counts.readdir += 1;
    return (orig.fsReaddirSync as (...a: unknown[]) => unknown).call(
      this,
      target,
      ...args,
    );
  };

  mutableFs.readFile = function (
    target: PathLike | number,
    optionsOrCallback: unknown,
    maybeCallback?: unknown,
  ) {
    const hasOptions = typeof optionsOrCallback !== "function";
    const callback = (hasOptions ? maybeCallback : optionsOrCallback) as
      | ((err: NodeJS.ErrnoException | null, data: Buffer | string) => void)
      | undefined;
    const matched =
      typeof target === "number"
        ? [...activeScopes].filter(
            (scope) => scope.active && scope.trackedFds.has(target),
          )
        : findMatchingScopes(target);
    if (matched.length === 0 || typeof callback !== "function") {
      return hasOptions
        ? (orig.fsReadFile as (...a: unknown[]) => unknown).call(
            this,
            target,
            optionsOrCallback,
            maybeCallback,
          )
        : (orig.fsReadFile as (...a: unknown[]) => unknown).call(
            this,
            target,
            optionsOrCallback,
          );
    }
    const encoding = hasOptions
      ? extractEncoding(optionsOrCallback)
      : undefined;
    const wrappedCallback = (
      err: NodeJS.ErrnoException | null,
      data: Buffer | string,
    ) => {
      if (!err) {
        const bytes = payloadByteLength(data);
        for (const scope of matched) {
          if (!scope.active) continue;
          scope.counts.readFile += 1;
          scope.counts.bytesRead += bytes;
        }
        callback(
          null,
          encoding && Buffer.isBuffer(data) ? data.toString(encoding) : data,
        );
        return;
      }
      callback(err, data);
    };
    if (encoding) {
      return (orig.fsReadFile as (...a: unknown[]) => unknown).call(
        this,
        target,
        stripEncodingOption(optionsOrCallback),
        wrappedCallback,
      );
    }
    return hasOptions
      ? (orig.fsReadFile as (...a: unknown[]) => unknown).call(
          this,
          target,
          optionsOrCallback,
          wrappedCallback,
        )
      : (orig.fsReadFile as (...a: unknown[]) => unknown).call(
          this,
          target,
          wrappedCallback,
        );
  };

  mutableFs.readFileSync = function (
    target: PathLike | number,
    ...args: unknown[]
  ) {
    const matched =
      typeof target === "number"
        ? [...activeScopes].filter(
            (scope) => scope.active && scope.trackedFds.has(target),
          )
        : findMatchingScopes(target);
    const encoding = extractEncoding(args[0]);
    syncReadFileBytesStack.push(0);
    let capturedRawBytes = 0;
    try {
      const result = (orig.fsReadFileSync as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
      capturedRawBytes =
        syncReadFileBytesStack[syncReadFileBytesStack.length - 1] ?? 0;
      let bytes: number;
      if (Buffer.isBuffer(result) || ArrayBuffer.isView(result)) {
        bytes = payloadByteLength(result);
      } else if (capturedRawBytes > 0) {
        bytes = capturedRawBytes;
      } else if (typeof result === "string" && result.length > 0) {
        try {
          const info =
            typeof target === "number"
              ? orig.fsFstatSync.call(this, target)
              : orig.fsStatSync.call(this, target);
          bytes =
            typeof info?.size === "number"
              ? info.size
              : payloadByteLength(result, encoding);
        } catch {
          bytes = payloadByteLength(result, encoding);
        }
      } else {
        bytes = 0;
      }
      for (const scope of matched) {
        if (!scope.active) continue;
        scope.counts.readFile += 1;
        scope.counts.bytesRead += bytes;
      }
      return result;
    } finally {
      syncReadFileBytesStack.pop();
    }
  };

  mutableFs.openSync = function (target: PathLike, ...args: unknown[]) {
    const fd = (orig.fsOpenSync as (...a: unknown[]) => number).call(
      this,
      target,
      ...args,
    );
    if (syncReadFileBytesStack.length === 0) {
      for (const scope of findMatchingScopes(target)) {
        scope.counts.open += 1;
        scope.trackedFds.add(fd);
      }
    }
    return fd;
  };

  mutableFs.readSync = function (fd: number, ...args: unknown[]) {
    const bytes = (orig.fsReadSync as (...a: unknown[]) => number).call(
      this,
      fd,
      ...args,
    );
    if (syncReadFileBytesStack.length > 0) {
      syncReadFileBytesStack[syncReadFileBytesStack.length - 1]! += bytes;
    } else {
      for (const scope of activeScopes) {
        if (scope.active && scope.trackedFds.has(fd)) {
          scope.counts.read += 1;
          scope.counts.bytesRead += bytes;
        }
      }
    }
    return bytes;
  };

  mutableFs.fstatSync = function (fd: number, ...args: unknown[]) {
    if (syncReadFileBytesStack.length === 0) {
      for (const scope of activeScopes) {
        if (scope.active && scope.trackedFds.has(fd)) {
          scope.counts.stat += 1;
        }
      }
    }
    return (orig.fsFstatSync as (...a: unknown[]) => unknown).call(
      this,
      fd,
      ...args,
    );
  };

  mutableFs.closeSync = function (fd: number) {
    for (const scope of activeScopes) scope.trackedFds.delete(fd);
    return orig.fsCloseSync.call(this, fd);
  };

  mutableFs.close = function (fd: number, ...args: unknown[]) {
    for (const scope of activeScopes) scope.trackedFds.delete(fd);
    return (orig.fsClose as (...a: unknown[]) => unknown).call(
      this,
      fd,
      ...args,
    );
  };

  mutableFs.createReadStream = function (target: PathLike, ...args: unknown[]) {
    const matched = findMatchingScopes(target);
    const stream = (
      orig.fsCreateReadStream as (...a: unknown[]) => fs.ReadStream
    ).call(this, target, ...args);
    if (matched.length > 0) {
      for (const scope of matched) scope.counts.open += 1;
      observeReadStream(stream, matched, extractEncoding(args[0]));
    }
    return stream;
  };

  syncBuiltinESMExports();
}

function uninstallGlobalHooksIfEmpty(): void {
  if (activeScopes.size > 0 || !pristine) return;
  const orig = pristine;
  pristine = null;

  const mutableFsp = fsp as unknown as Record<string, unknown>;
  mutableFsp.stat = orig.fspStat;
  mutableFsp.lstat = orig.fspLstat;
  mutableFsp.readdir = orig.fspReaddir;
  mutableFsp.opendir = orig.fspOpendir;
  mutableFsp.readFile = orig.fspReadFile;
  mutableFsp.open = orig.fspOpen;

  const mutableFs = fs as unknown as Record<string, unknown>;
  mutableFs.statSync = orig.fsStatSync;
  mutableFs.lstatSync = orig.fsLstatSync;
  mutableFs.readdirSync = orig.fsReaddirSync;
  mutableFs.readFileSync = orig.fsReadFileSync;
  mutableFs.readFile = orig.fsReadFile;
  mutableFs.openSync = orig.fsOpenSync;
  mutableFs.readSync = orig.fsReadSync;
  mutableFs.fstatSync = orig.fsFstatSync;
  mutableFs.closeSync = orig.fsCloseSync;
  mutableFs.close = orig.fsClose;
  mutableFs.createReadStream = orig.fsCreateReadStream;

  syncBuiltinESMExports();
}

/**
 * Temporarily instrument `node:fs` and `node:fs/promises` (synced into live ESM
 * named imports via `syncBuiltinESMExports()`) for operations under `root`.
 *
 * Supports nested and overlapping scopes via a reference-counted global patch
 * layer, restores every patched `FileHandle` and builtin binding cleanly in
 * `finally`, canonicalizes symlinked targets, avoids double-counting internal
 * `readFileSync` reads, and observes `ReadStream` bytes passively without
 * switching streams into flowing mode.
 */
export async function withFsCounters<T>(
  options: FsCounterOptions,
  fn: (counters: FsCounterHandle) => Promise<T> | T,
): Promise<{ result: T; counts: FsCounterSnapshot }> {
  installGlobalHooks();
  const realpathSyncFn = pristine!.fsRealpathSync;
  const rawRoots = Array.isArray(options.root) ? options.root : [options.root];
  const roots = [
    ...new Set([
      ...rawRoots.map((entry) => path.resolve(entry)),
      ...rawRoots.map((entry) => realpathFallback(entry, realpathSyncFn)),
    ]),
  ];

  const scope: ScopeState = {
    active: true,
    roots,
    counts: emptyCounts(),
    trackedFds: new Set<number>(),
    trackedHandles: new Set<fsp.FileHandle>(),
  };
  activeScopes.add(scope);

  try {
    const handle: FsCounterHandle = {
      snapshot: () => ({ ...scope.counts }),
      reset: () => {
        scope.counts = emptyCounts();
      },
    };
    const result = await fn(handle);
    return { result, counts: { ...scope.counts } };
  } finally {
    scope.active = false;
    activeScopes.delete(scope);
    for (const fileHandle of scope.trackedHandles) {
      const record = wrappedHandles.get(fileHandle);
      if (record) {
        record.scopes.delete(scope);
        restoreHandleIfUnused(fileHandle);
      }
    }
    scope.trackedHandles.clear();
    scope.trackedFds.clear();
    uninstallGlobalHooksIfEmpty();
  }
}
