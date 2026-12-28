import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import ts from "typescript";

const entries = {
  wrapper: "scripts/dev.js",
  "provider-host": "scripts/provider-runtime-host.mjs",
};

// Keep a deleted input in the graph so restoring it can clear the notice.
function missingSource(error) {
  if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
}

export function readDevRuntimeSource(
  root,
  component,
  entry = entries[component],
) {
  const graph = walkSourceGraph(root, component, entry);
  let step = graph.next();
  while (!step.done) {
    let source;
    try {
      source = readFileSync(step.value);
    } catch (error) {
      missingSource(error);
    }
    step = graph.next(source);
  }
  return step.value;
}

/** The same graph, read without holding a server's event loop. */
export async function readDevRuntimeSourceAsync(root, component, signal) {
  const graph = walkSourceGraph(root, component, entries[component]);
  let step = graph.next();
  while (!step.done) {
    signal?.throwIfAborted();
    const source = await readFile(step.value, { signal }).catch(missingSource);
    step = graph.next(source);
  }
  signal?.throwIfAborted();
  return step.value;
}

/** Yields each path to read, takes its contents and returns the fingerprint. */
function* walkSourceGraph(root, component, entry) {
  const files = new Map();
  const pending = [resolve(root, entry)];
  const extensions = component === "wrapper" ? /\.[cm]?js$/ : /\.[cm]?[jt]s$/;
  while (pending.length > 0) {
    const absolute = pending.pop();
    const path = relative(root, absolute).split(sep).join("/");
    if (files.has(path)) continue;
    const source = yield absolute;
    files.set(path, source);
    if (source === undefined) continue;

    for (const { fileName } of ts.preProcessFile(
      source.toString("utf8"),
      true,
      true,
    ).importedFiles) {
      if (!/^\.\.?\//.test(fileName) || !extensions.test(fileName)) continue;
      const imported = resolve(dirname(absolute), fileName);
      const fromRoot = relative(root, imported);
      if (
        fromRoot === ".." ||
        fromRoot.startsWith(`..${sep}`) ||
        isAbsolute(fromRoot) ||
        fromRoot.split(sep).includes("node_modules")
      )
        continue;
      pending.push(imported);
    }
  }

  const hash = createHash("sha256");
  const paths = [...files.keys()].sort();
  for (const path of paths) {
    const source = files.get(path);
    hash.update(`${Buffer.byteLength(path)}:${path}:${source?.length ?? -1}:`);
    if (source !== undefined) hash.update(source);
  }
  const entrySource = files.get(
    relative(root, resolve(root, entry)).split(sep).join("/"),
  );
  return {
    paths,
    dependencySha256: hash.digest("hex"),
    entrySha256:
      entrySource && createHash("sha256").update(entrySource).digest("hex"),
  };
}
