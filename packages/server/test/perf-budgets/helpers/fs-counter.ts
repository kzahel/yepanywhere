import fs, { type PathLike } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface FsCounterSnapshot {
  open: number;
  stat: number;
  lstat: number;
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

function normalizeRoot(root: string): string {
  const resolved = path.resolve(root);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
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

function matchesAnyRoot(
  targetPath: string | undefined,
  roots: readonly string[],
): boolean {
  if (!targetPath) return false;
  const resolved = path.resolve(targetPath);
  for (const root of roots) {
    if (resolved === root) return true;
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (resolved.startsWith(prefix)) return true;
  }
  return false;
}

function payloadByteLength(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value);
  if (Buffer.isBuffer(value)) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return 0;
}

/**
 * Temporarily instrument `node:fs` and `node:fs/promises` (synced into live ESM
 * named imports via `syncBuiltinESMExports()`) for operations under `root`,
 * restoring every patched binding in `finally`.
 */
export async function withFsCounters<T>(
  options: FsCounterOptions,
  fn: (counters: FsCounterHandle) => Promise<T> | T,
): Promise<{ result: T; counts: FsCounterSnapshot }> {
  const rawRoots = Array.isArray(options.root) ? options.root : [options.root];
  const roots = [
    ...new Set([
      ...rawRoots.map((entry) => path.resolve(entry)),
      ...rawRoots.map((entry) => normalizeRoot(entry)),
    ]),
  ];

  let counts = emptyCounts();
  const trackedFds = new Set<number>();
  const trackedHandles = new WeakSet<object>();

  const matches = (target: unknown): boolean =>
    matchesAnyRoot(pathLikeToString(target), roots);

  const trackReadStream = (stream: fs.ReadStream) => {
    let countedBytes = 0;
    const flushBytes = () => {
      const delta = stream.bytesRead - countedBytes;
      if (delta > 0) {
        countedBytes += delta;
        counts.bytesRead += delta;
      }
    };
    stream.on("data", (chunk: string | Buffer) => {
      counts.read += 1;
      const before = stream.bytesRead;
      if (before > countedBytes) {
        flushBytes();
      } else {
        const len = payloadByteLength(chunk);
        countedBytes += len;
        counts.bytesRead += len;
      }
    });
    stream.once("end", flushBytes);
    stream.once("close", flushBytes);
  };

  // Save originals before patching.
  const origFspStat = fsp.stat;
  const origFspLstat = fsp.lstat;
  const origFspReaddir = fsp.readdir;
  const origFspReadFile = fsp.readFile;
  const origFspOpen = fsp.open;

  const origFsStatSync = fs.statSync;
  const origFsLstatSync = fs.lstatSync;
  const origFsReaddirSync = fs.readdirSync;
  const origFsReadFileSync = fs.readFileSync;
  const origFsOpenSync = fs.openSync;
  const origFsReadSync = fs.readSync;
  const origFsFstatSync = fs.fstatSync;
  const origFsCloseSync = fs.closeSync;
  const origFsClose = fs.close;
  const origFsCreateReadStream = fs.createReadStream;

  try {
    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fsp as any).stat = async function (target: PathLike, ...args: unknown[]) {
      if (matches(target)) counts.stat += 1;
      return (origFspStat as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fsp as any).lstat = async function (target: PathLike, ...args: unknown[]) {
      if (matches(target)) counts.lstat += 1;
      return (origFspLstat as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fsp as any).readdir = async function (
      target: PathLike,
      ...args: unknown[]
    ) {
      if (matches(target)) counts.readdir += 1;
      return (origFspReaddir as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fsp as any).readFile = async function (
      target: PathLike | fsp.FileHandle,
      ...args: unknown[]
    ) {
      const matched =
        matches(target) ||
        (typeof target === "object" &&
          target !== null &&
          trackedHandles.has(target));
      if (matched) counts.readFile += 1;
      const result = await (
        origFspReadFile as (...a: unknown[]) => unknown
      ).call(this, target, ...args);
      if (matched) counts.bytesRead += payloadByteLength(result);
      return result;
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fsp as any).open = async function (target: PathLike, ...args: unknown[]) {
      const matched = matches(target);
      if (matched) counts.open += 1;
      const handle = (await (
        origFspOpen as (...a: unknown[]) => Promise<fsp.FileHandle>
      ).call(this, target, ...args)) as fsp.FileHandle;
      if (matched) {
        trackedHandles.add(handle);
        const origRead = handle.read.bind(handle);
        const origReadv = handle.readv.bind(handle);
        const origHandleReadFile = handle.readFile.bind(handle);
        const origHandleStat = handle.stat.bind(handle);
        const origHandleStream = handle.createReadStream.bind(handle);

        // biome-ignore lint/suspicious/noExplicitAny: variadic FileHandle overload wrapper
        (handle as any).read = async (...readArgs: unknown[]) => {
          counts.read += 1;
          const result = await (
            origRead as (...a: unknown[]) => Promise<{ bytesRead: number }>
          )(...readArgs);
          counts.bytesRead += result?.bytesRead ?? 0;
          return result;
        };

        // biome-ignore lint/suspicious/noExplicitAny: variadic FileHandle overload wrapper
        (handle as any).readv = async (...readArgs: unknown[]) => {
          counts.read += 1;
          const result = await (
            origReadv as (...a: unknown[]) => Promise<{ bytesRead: number }>
          )(...readArgs);
          counts.bytesRead += result?.bytesRead ?? 0;
          return result;
        };

        // biome-ignore lint/suspicious/noExplicitAny: variadic FileHandle overload wrapper
        (handle as any).readFile = async (...readArgs: unknown[]) => {
          counts.readFile += 1;
          const result = await (
            origHandleReadFile as (...a: unknown[]) => Promise<unknown>
          )(...readArgs);
          counts.bytesRead += payloadByteLength(result);
          return result;
        };

        // biome-ignore lint/suspicious/noExplicitAny: variadic FileHandle overload wrapper
        (handle as any).stat = async (...statArgs: unknown[]) => {
          counts.stat += 1;
          return (origHandleStat as (...a: unknown[]) => Promise<unknown>)(
            ...statArgs,
          );
        };

        // biome-ignore lint/suspicious/noExplicitAny: variadic FileHandle overload wrapper
        (handle as any).createReadStream = (...streamArgs: unknown[]) => {
          const stream = (
            origHandleStream as (...a: unknown[]) => fs.ReadStream
          )(...streamArgs);
          trackReadStream(stream);
          return stream;
        };
      }
      return handle;
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).statSync = function (target: PathLike, ...args: unknown[]) {
      if (matches(target)) counts.stat += 1;
      return (origFsStatSync as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).lstatSync = function (target: PathLike, ...args: unknown[]) {
      if (matches(target)) counts.lstat += 1;
      return (origFsLstatSync as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).readdirSync = function (target: PathLike, ...args: unknown[]) {
      if (matches(target)) counts.readdir += 1;
      return (origFsReaddirSync as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).readFileSync = function (
      target: PathLike | number,
      ...args: unknown[]
    ) {
      const matched =
        typeof target === "number" ? trackedFds.has(target) : matches(target);
      if (matched) counts.readFile += 1;
      const result = (origFsReadFileSync as (...a: unknown[]) => unknown).call(
        this,
        target,
        ...args,
      );
      if (matched) counts.bytesRead += payloadByteLength(result);
      return result;
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).openSync = function (target: PathLike, ...args: unknown[]) {
      const matched = matches(target);
      const fd = (origFsOpenSync as (...a: unknown[]) => number).call(
        this,
        target,
        ...args,
      );
      if (matched) {
        counts.open += 1;
        trackedFds.add(fd);
      }
      return fd;
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).readSync = function (fd: number, ...args: unknown[]) {
      const bytes = (origFsReadSync as (...a: unknown[]) => number).call(
        this,
        fd,
        ...args,
      );
      if (trackedFds.has(fd)) {
        counts.read += 1;
        counts.bytesRead += bytes;
      }
      return bytes;
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).fstatSync = function (fd: number, ...args: unknown[]) {
      if (trackedFds.has(fd)) counts.stat += 1;
      return (origFsFstatSync as (...a: unknown[]) => unknown).call(
        this,
        fd,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).closeSync = function (fd: number) {
      trackedFds.delete(fd);
      return origFsCloseSync.call(this, fd);
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).close = function (fd: number, ...args: unknown[]) {
      trackedFds.delete(fd);
      return (origFsClose as (...a: unknown[]) => unknown).call(
        this,
        fd,
        ...args,
      );
    };

    // biome-ignore lint/suspicious/noExplicitAny: variadic builtin overload wrapper
    (fs as any).createReadStream = function (
      target: PathLike,
      ...args: unknown[]
    ) {
      const stream = (
        origFsCreateReadStream as (...a: unknown[]) => fs.ReadStream
      ).call(this, target, ...args);
      if (matches(target)) {
        counts.open += 1;
        trackReadStream(stream);
      }
      return stream;
    };

    syncBuiltinESMExports();

    const handle: FsCounterHandle = {
      snapshot: () => ({ ...counts }),
      reset: () => {
        counts = emptyCounts();
      },
    };
    const result = await fn(handle);
    return { result, counts: { ...counts } };
  } finally {
    const mutableFsp = fsp as unknown as Record<string, unknown>;
    mutableFsp.stat = origFspStat;
    mutableFsp.lstat = origFspLstat;
    mutableFsp.readdir = origFspReaddir;
    mutableFsp.readFile = origFspReadFile;
    mutableFsp.open = origFspOpen;

    const mutableFs = fs as unknown as Record<string, unknown>;
    mutableFs.statSync = origFsStatSync;
    mutableFs.lstatSync = origFsLstatSync;
    mutableFs.readdirSync = origFsReaddirSync;
    mutableFs.readFileSync = origFsReadFileSync;
    mutableFs.openSync = origFsOpenSync;
    mutableFs.readSync = origFsReadSync;
    mutableFs.fstatSync = origFsFstatSync;
    mutableFs.closeSync = origFsCloseSync;
    mutableFs.close = origFsClose;
    mutableFs.createReadStream = origFsCreateReadStream;

    syncBuiltinESMExports();
  }
}
