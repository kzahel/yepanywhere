import path from "node:path";
import ts from "typescript";

/**
 * Import graph of one package's source files, with `import type` edges
 * included, and the groups of files that depend on each other through it.
 * Contract: topics/import-cycle-report.md
 */

const TYPESCRIPT_JSX = /\.[jt]sx$/;

/** Whether TypeScript erases the whole statement. */
function isErased(statement, clause, bindings) {
  if (statement.isTypeOnly || clause?.isTypeOnly) return true;
  const elements = bindings?.elements;
  return (
    !clause?.name &&
    elements?.length > 0 &&
    elements.every((element) => element.isTypeOnly)
  );
}

/** `import("./x.js").Name` types anywhere in a file. TypeScript erases them. */
function findInlineImportTypes(sourceFile) {
  const found = [];
  const visit = (node) => {
    if (ts.isImportTypeNode(node)) {
      const specifier = node.argument.literal?.text;
      if (specifier?.startsWith(".")) {
        let name = node.qualifier;
        while (name && ts.isQualifiedName(name)) name = name.left;
        found.push({ specifier, names: [name?.text ?? "*"], erased: true });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * Relative imports, re-exports and inline `import("…")` types in one file, with
 * the names they use.
 */
export function findImports(file, source) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    TYPESCRIPT_JSX.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const declared = sourceFile.statements.flatMap((statement) => {
    const isExport = ts.isExportDeclaration(statement);
    if (!isExport && !ts.isImportDeclaration(statement)) return [];
    const specifier = statement.moduleSpecifier?.text;
    if (!specifier?.startsWith(".")) return [];
    const clause = statement.importClause;
    const bindings = isExport ? statement.exportClause : clause?.namedBindings;
    const names = [
      clause?.name?.text,
      ...(bindings?.elements?.map((element) => element.name.text) ?? []),
      ...(bindings && !bindings.elements ? ["*"] : []),
      ...(isExport && !bindings ? ["*"] : []),
    ].filter(Boolean);
    return [
      { specifier, names, erased: isErased(statement, clause, bindings) },
    ];
  });
  // Walking every node is slow, and few files have an inline import.
  return /\bimport\s*\(/.test(source)
    ? [...declared, ...findInlineImportTypes(sourceFile)]
    : declared;
}

function resolveImport(from, specifier, files) {
  const target = path.posix.join(path.posix.dirname(from), specifier);
  const stem = target.replace(/\.jsx?$/, "");
  return [
    target,
    ...[stem, target].flatMap((base) => [`${base}.ts`, `${base}.tsx`]),
    `${target}/index.ts`,
    `${target}/index.tsx`,
  ].find((candidate) => files.has(candidate));
}

/**
 * Map from each file to a map of the files it imports. An edge holds the names
 * used and whether every import behind it is erased (type-only).
 */
export function buildGraph(sources) {
  const graph = new Map([...sources.keys()].map((file) => [file, new Map()]));
  for (const [file, source] of sources) {
    const edges = graph.get(file);
    for (const { specifier, names, erased } of findImports(file, source)) {
      const target = resolveImport(file, specifier, sources);
      if (!target || target === file) continue;
      const known = edges.get(target);
      edges.set(target, {
        names: [...new Set([...(known?.names ?? []), ...names])],
        erased: erased && (known?.erased ?? true),
      });
    }
  }
  return graph;
}

/** Follow edges out of `start`, appending each file once its targets are done. */
function visitDepthFirst(start, targetsOf, seen, finished) {
  if (seen.has(start)) return;
  seen.add(start);
  const stack = [{ file: start, targets: targetsOf(start) }];
  while (stack.length > 0) {
    const top = stack.at(-1);
    const { value, done } = top.targets.next();
    if (done) {
      finished.push(top.file);
      stack.pop();
    } else if (!seen.has(value)) {
      seen.add(value);
      stack.push({ file: value, targets: targetsOf(value) });
    }
  }
}

/**
 * Groups of two or more files that each reach every other, largest first
 * (Kosaraju). `skip` leaves out some importers' edges to one target.
 */
export function findCycleGroups(graph, skip) {
  const kept = (from, to) =>
    graph.has(to) && !(skip?.target === to && skip.importers.has(from));
  const reversed = new Map([...graph.keys()].map((file) => [file, []]));
  for (const [from, edges] of graph) {
    for (const to of edges.keys()) {
      if (kept(from, to)) reversed.get(to).push(from);
    }
  }
  const finished = [];
  const seen = new Set();
  const targetsOf = (file) =>
    graph
      .get(file)
      .keys()
      .filter((to) => kept(file, to));
  for (const file of graph.keys()) {
    visitDepthFirst(file, targetsOf, seen, finished);
  }
  const groups = [];
  const grouped = new Set();
  for (const file of finished.reverse()) {
    const group = [];
    visitDepthFirst(file, (f) => reversed.get(f).values(), grouped, group);
    if (group.length > 1) groups.push(group.sort());
  }
  return groups.sort((a, b) => b.length - a.length);
}

function largestSize(groups) {
  return groups[0]?.length ?? 0;
}

function subgraph(graph, files) {
  const kept = new Set(files);
  return new Map(
    files.map((file) => [
      file,
      new Map([...graph.get(file)].filter(([to]) => kept.has(to))),
    ]),
  );
}

/** Per file, the group's type-only imports of it: who, and which names. */
function typeImportsByTarget(graph) {
  const targets = new Map();
  for (const [from, edges] of graph) {
    for (const [to, { names, erased }] of edges) {
      if (!erased) continue;
      const entry = targets.get(to) ?? {
        importers: new Set(),
        names: new Set(),
      };
      entry.importers.add(from);
      for (const name of names) entry.names.add(name);
      targets.set(to, entry);
    }
  }
  return targets;
}

/**
 * Up to `count` files whose types, declared elsewhere, would most shrink the
 * largest group, each assuming the ones before it. Lint keeps runtime imports
 * acyclic, so every group is held together by type-only imports. A search
 * result, not a judgment that a move is sensible: it ignores what the moved
 * types themselves import.
 */
export function suggestTypeMoves(graph, count) {
  const remaining = new Map(
    [...graph].map(([file, edges]) => [file, new Map(edges)]),
  );
  const moves = [];
  while (moves.length < count) {
    const [group] = findCycleGroups(remaining);
    if (!group) break;
    const local = subgraph(remaining, group);
    let best;
    for (const [file, { importers, names }] of typeImportsByTarget(local)) {
      const left = largestSize(
        findCycleGroups(local, { importers, target: file }),
      );
      if (!best || left < best.left) best = { file, importers, names, left };
    }
    if (!best) break;
    for (const from of best.importers) remaining.get(from).delete(best.file);
    moves.push({
      file: best.file,
      names: [...best.names].sort(),
      largestAfter: largestSize(findCycleGroups(remaining)),
    });
  }
  return moves;
}

/** Imports absent from `base` that run inside one of `graph`'s cycle groups. */
export function findAddedCycleImports(graph, base) {
  const groupOf = new Map(
    findCycleGroups(graph).flatMap((group) =>
      group.map((file) => [file, group]),
    ),
  );
  return [...graph].flatMap(([from, edges]) =>
    [...edges]
      .filter(
        ([to]) =>
          groupOf.has(from) &&
          groupOf.get(from) === groupOf.get(to) &&
          !base.get(from)?.has(to),
      )
      .map(([to, { names }]) => ({ from, to, names })),
  );
}

export function summarize(graph) {
  const groups = findCycleGroups(graph);
  return { largest: largestSize(groups), files: groups.flat().length };
}
