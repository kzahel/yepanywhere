import { execFileSync } from "node:child_process";
import ts from "typescript";

const SOURCE_PATHSPEC = ":(glob)packages/server/src/**";
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXCLUDED_SOURCE =
  /(?:\/__tests__\/|\/test\/|\/tests\/|\/generated\/|\.test\.|\.spec\.|\.test-support\.|\.d\.ts$)/;

/**
 * List production server source files (tracked plus untracked-but-not-ignored)
 * matching the shared server lint scope.
 */
export function listServerProductionSources(repoRoot) {
  const output = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      SOURCE_PATHSPEC,
    ],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return [...new Set(output.split("\0"))]
    .filter((file) => SOURCE_EXTENSION.test(file))
    .filter((file) => !EXCLUDED_SOURCE.test(`/${file}`))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function parseSourceFile(file, source) {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

export function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

export function propertyNameText(node) {
  if (!node) return undefined;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function enclosingClassName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (
      (ts.isClassDeclaration(current) || ts.isClassExpression(current)) &&
      current.name
    ) {
      return current.name.text;
    }
  }
  return undefined;
}

export function resolveOwnerName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isConstructorDeclaration(current)) {
      const cls = enclosingClassName(current);
      return cls ? `${cls}.constructor` : "constructor";
    }
    if (
      ts.isMethodDeclaration(current) ||
      ts.isGetAccessorDeclaration(current) ||
      ts.isSetAccessorDeclaration(current)
    ) {
      const method = propertyNameText(current.name);
      if (method) {
        const cls = enclosingClassName(current);
        return cls ? `${cls}.${method}` : method;
      }
    }
    if (ts.isFunctionDeclaration(current) && current.name) {
      return current.name.text;
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      if (ts.isFunctionExpression(current) && current.name) {
        return current.name.text;
      }
      const parent = current.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        return parent.name.text;
      }
      if (ts.isPropertyDeclaration(parent)) {
        const prop = propertyNameText(parent.name);
        if (prop) {
          const cls = enclosingClassName(parent);
          return cls ? `${cls}.${prop}` : prop;
        }
      }
      if (ts.isPropertyAssignment(parent)) {
        const prop = propertyNameText(parent.name);
        if (prop) return prop;
      }
    }
  }
  return "<module>";
}

function isInTypePosition(node) {
  for (let current = node; current; current = current.parent) {
    if (
      ts.isTypeNode(current) ||
      ts.isTypeQueryNode(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isTypeAliasDeclaration(current)
    ) {
      return true;
    }
  }
  return false;
}

function isTypeofOperand(node) {
  let current = node;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent))
  ) {
    current = current.parent;
  }
  return ts.isTypeOfExpression(current.parent);
}

function isCalleeOfCall(node) {
  let current = node;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent))
  ) {
    current = current.parent;
  }
  return (
    ts.isCallExpression(current.parent) && current.parent.expression === current
  );
}

function isDeclarationName(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isBindingElement(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent)
  ) {
    return parent.name === node;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  return false;
}

function isModuleBuiltin(specifier) {
  return specifier === "node:module" || specifier === "module";
}

function bindPatternIdentifiers(pattern, scope, value) {
  if (ts.isIdentifier(pattern)) {
    scope.set(pattern.text, value);
    return;
  }
  if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)) {
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue;
      bindPatternIdentifiers(element.name, scope, value);
    }
  }
}

/**
 * Lexically scope-aware AST scanner for tracked module/API usages.
 *
 * Handles:
 * - static imports (default, namespace, named, aliased),
 * - re-exports (`export { x } from "mod"`, `export * from "mod"`, local `export { alias }`),
 * - `require("mod")`, `createRequire(...)("mod")`, and namespace `mod.createRequire(...)("mod")`,
 * - inline member calls (`require("node:fs").readFileSync(...)`, `(await import(...)).fn()`),
 * - destructured dynamic imports (`const { x } = await import("mod")`),
 * - local variable aliasing, destructuring, bracket access, and escaped bindings,
 * - lexical shadowing (parameters, local const/let/var, catch bindings, nested functions/classes).
 */
export function scanScopedModuleUsages(file, source, spec) {
  const sourceFile = parseSourceFile(file, source);
  const scopes = [new Map()];
  const handledNodes = new WeakSet();
  const reportedModuleLoads = new WeakSet();

  const currentScope = () => scopes[scopes.length - 1];

  const lookup = (name) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const scope = scopes[i];
      if (scope.has(name)) {
        return scope.get(name) ?? undefined;
      }
    }
    return undefined;
  };

  // Global `require` exists in CJS / ambient scripts unless shadowed.
  scopes[0].set("require", { kind: "require" });

  const lineOf = (node) =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
    1;

  const notifyModuleLoad = (node, mod, loadKind) => {
    if (reportedModuleLoads.has(node)) return;
    reportedModuleLoads.add(node);
    spec.onModuleLoad?.({ node, line: lineOf(node), module: mod, loadKind });
  };

  const notifyApiUsage = (node, apiInfo, mode) => {
    spec.onApiUsage?.({
      node,
      line: lineOf(node),
      owner: resolveOwnerName(node),
      api: apiInfo,
      mode,
    });
  };

  const resolveCreateRequireExpr = (expr) => {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return false;
    if (ts.isIdentifier(unwrapped)) {
      return lookup(unwrapped.text)?.kind === "createRequire";
    }
    const member = resolveMemberInfo(unwrapped);
    return member?.kind === "createRequire";
  };

  const resolveRequireFnExpr = (expr) => {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return false;
    if (ts.isIdentifier(unwrapped)) {
      return lookup(unwrapped.text)?.kind === "require";
    }
    if (
      ts.isCallExpression(unwrapped) &&
      resolveCreateRequireExpr(unwrapped.expression)
    ) {
      return true;
    }
    return false;
  };

  const resolveModuleExpr = (expr) => {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return undefined;

    if (ts.isAwaitExpression(unwrapped)) {
      return resolveModuleExpr(unwrapped.expression);
    }

    if (ts.isIdentifier(unwrapped)) {
      const binding = lookup(unwrapped.text);
      return binding?.kind === "module" ? binding.module : undefined;
    }

    if (ts.isCallExpression(unwrapped)) {
      // Dynamic `import("mod")`
      if (
        unwrapped.expression.kind === ts.SyntaxKind.ImportKeyword &&
        unwrapped.arguments.length >= 1 &&
        ts.isStringLiteral(unwrapped.arguments[0])
      ) {
        const mod = unwrapped.arguments[0].text;
        notifyModuleLoad(unwrapped, mod, "dynamic-import");
        return mod;
      }
      // `require("mod")` / `req("mod")` / `createRequire(...)("mod")` / `modNs.createRequire(...)("mod")`
      if (
        unwrapped.arguments.length >= 1 &&
        ts.isStringLiteral(unwrapped.arguments[0]) &&
        resolveRequireFnExpr(unwrapped.expression)
      ) {
        const mod = unwrapped.arguments[0].text;
        notifyModuleLoad(unwrapped, mod, "require");
        return mod;
      }
    }

    return undefined;
  };

  const resolveMemberInfo = (expr) => {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return undefined;
    let baseExpr;
    let propName;
    if (ts.isPropertyAccessExpression(unwrapped)) {
      baseExpr = unwrapped.expression;
      propName = unwrapped.name.text;
    } else if (ts.isElementAccessExpression(unwrapped)) {
      baseExpr = unwrapped.expression;
      propName = propertyNameText(
        unwrapExpression(unwrapped.argumentExpression),
      );
    } else {
      return undefined;
    }
    if (!propName) return undefined;
    const mod = resolveModuleExpr(baseExpr);
    if (!mod) return undefined;
    if (isModuleBuiltin(mod) && propName === "createRequire") {
      return { kind: "createRequire" };
    }
    const api = spec.resolveApi(mod, propName);
    if (api) return { kind: "api", api };
    return undefined;
  };

  const resolveBindingFromInit = (initExpr) => {
    const unwrapped = unwrapExpression(initExpr);
    if (!unwrapped) return undefined;

    if (
      ts.isCallExpression(unwrapped) &&
      resolveCreateRequireExpr(unwrapped.expression)
    ) {
      return { kind: "require" };
    }

    const mod = resolveModuleExpr(unwrapped);
    if (mod) return { kind: "module", module: mod };

    if (ts.isIdentifier(unwrapped)) {
      return lookup(unwrapped.text);
    }

    return resolveMemberInfo(unwrapped);
  };

  // Pass 1: register top-level imports and re-exports in the root scope.
  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      const mod = statement.moduleSpecifier.text;
      notifyModuleLoad(statement, mod, "import");
      if (!clause) continue;

      if (clause.name) {
        currentScope().set(clause.name.text, { kind: "module", module: mod });
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          currentScope().set(clause.namedBindings.name.text, {
            kind: "module",
            module: mod,
          });
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const imported = (el.propertyName ?? el.name).text;
            const local = el.name.text;
            if (isModuleBuiltin(mod) && imported === "createRequire") {
              currentScope().set(local, { kind: "createRequire" });
            } else {
              const api = spec.resolveApi(mod, imported);
              if (api) {
                currentScope().set(local, { kind: "api", api });
              }
            }
          }
        }
      }
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      if (
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const mod = statement.moduleSpecifier.text;
        notifyModuleLoad(statement, mod, "export");
        if (
          statement.exportClause &&
          ts.isNamedExports(statement.exportClause)
        ) {
          for (const el of statement.exportClause.elements) {
            if (el.isTypeOnly) continue;
            const exported = (el.propertyName ?? el.name).text;
            const api = spec.resolveApi(mod, exported);
            if (api) notifyApiUsage(el, api, "reexport");
          }
        } else {
          // `export * from "mod"` or `export * as ns from "mod"`
          const starApi = spec.resolveStarReexport?.(mod);
          if (starApi) notifyApiUsage(statement, starApi, "reexport");
        }
      }
    }
  }

  const predeclareScope = (statements) => {
    const scope = currentScope();
    // First register hoisted functions, classes, and non-alias variable shadows
    // so closures and statements earlier in the scope observe them accurately.
    const varDecls = [];
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        scope.set(stmt.name.text, null);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        scope.set(stmt.name.text, null);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          varDecls.push(decl);
          bindPatternIdentifiers(decl.name, scope, null);
        }
      }
    }
    // Resolve tracked variable bindings (e.g. `const rf = fs.readFileSync`,
    // `const req = mod.createRequire(...)`, `const { loadSqliteDriver } = await import(...)`)
    // in a small fixed-point pass so chains and out-of-order references resolve.
    for (let pass = 0; pass < 3 && varDecls.length > 0; pass += 1) {
      let changed = false;
      for (const decl of varDecls) {
        if (!decl.initializer) continue;
        const binding = resolveBindingFromInit(decl.initializer);
        if (!binding) continue;
        if (ts.isIdentifier(decl.name)) {
          const prev = scope.get(decl.name.text);
          if (!prev) {
            scope.set(decl.name.text, binding);
            changed = true;
          }
        } else if (
          ts.isObjectBindingPattern(decl.name) &&
          binding.kind === "module"
        ) {
          for (const el of decl.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const prop = propertyNameText(el.propertyName) ?? el.name.text;
            let resolved = null;
            if (isModuleBuiltin(binding.module) && prop === "createRequire") {
              resolved = { kind: "createRequire" };
            } else {
              const api = spec.resolveApi(binding.module, prop);
              if (api) resolved = { kind: "api", api };
            }
            if (resolved && !scope.get(el.name.text)) {
              scope.set(el.name.text, resolved);
              changed = true;
            }
          }
        }
      }
      if (!changed) break;
    }
  };

  const isExportedVariableDeclaration = (decl) => {
    const list = decl.parent;
    const stmt =
      list && ts.isVariableDeclarationList(list) ? list.parent : null;
    if (!stmt || !ts.isVariableStatement(stmt)) return false;
    return (
      stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword) ??
      false
    );
  };

  const bindVariableDeclaration = (decl) => {
    const scope = currentScope();
    const exported = isExportedVariableDeclaration(decl);
    if (!decl.initializer) {
      bindPatternIdentifiers(decl.name, scope, null);
      return;
    }

    const binding = resolveBindingFromInit(decl.initializer);
    if (binding) {
      // Visit inner call arguments (e.g. `createRequire(expr)`) without flagging
      // the alias initializer itself as an escaped binding.
      const initUnwrapped = unwrapExpression(decl.initializer);
      if (initUnwrapped) handledNodes.add(initUnwrapped);
      if (ts.isIdentifier(decl.name)) {
        scope.set(decl.name.text, binding);
        if (exported && binding.kind === "api") {
          notifyApiUsage(decl, binding.api, "reexport");
        } else if (exported && binding.kind === "module") {
          const starApi = spec.resolveStarReexport?.(binding.module);
          if (starApi) notifyApiUsage(decl, starApi, "reexport");
        }
      } else if (
        ts.isObjectBindingPattern(decl.name) &&
        binding.kind === "module"
      ) {
        for (const el of decl.name.elements) {
          if (el.initializer) visit(el.initializer);
          if (!ts.isIdentifier(el.name)) {
            bindPatternIdentifiers(el.name, scope, null);
            continue;
          }
          const prop = propertyNameText(el.propertyName) ?? el.name.text;
          if (isModuleBuiltin(binding.module) && prop === "createRequire") {
            scope.set(el.name.text, { kind: "createRequire" });
          } else {
            const api = spec.resolveApi(binding.module, prop);
            scope.set(el.name.text, api ? { kind: "api", api } : null);
            if (exported && api) {
              notifyApiUsage(el, api, "reexport");
            }
          }
        }
      } else {
        bindPatternIdentifiers(decl.name, scope, null);
      }
      return;
    }

    // Normal initializer: inspect initializer before shadowing `decl.name`
    // (covers `const x = readFileSync(p)` and `const statSync = () => {}`).
    visit(decl.initializer);
    // Also inspect any default initializers in binding patterns.
    const visitDefaults = (pattern) => {
      if (
        ts.isObjectBindingPattern(pattern) ||
        ts.isArrayBindingPattern(pattern)
      ) {
        for (const el of pattern.elements) {
          if (ts.isOmittedExpression(el)) continue;
          if (el.initializer) visit(el.initializer);
          visitDefaults(el.name);
        }
      }
    };
    visitDefaults(decl.name);
    bindPatternIdentifiers(decl.name, scope, null);
  };

  const visitFunctionLike = (fnNode) => {
    const fnScope = new Map();
    if (ts.isFunctionExpression(fnNode) && fnNode.name) {
      fnScope.set(fnNode.name.text, null);
    }
    scopes.push(fnScope);
    try {
      for (const param of fnNode.parameters) {
        if (param.initializer) visit(param.initializer);
        bindPatternIdentifiers(param.name, fnScope, null);
      }
      if (fnNode.body) {
        if (ts.isBlock(fnNode.body)) {
          predeclareScope(fnNode.body.statements);
          for (const stmt of fnNode.body.statements) visit(stmt);
        } else {
          visit(fnNode.body);
        }
      }
    } finally {
      scopes.pop();
    }
  };

  const visit = (node) => {
    if (isInTypePosition(node)) return;

    // Local re-exports: `export { alias }` without `from`.
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      !node.moduleSpecifier &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const el of node.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const local = (el.propertyName ?? el.name).text;
        const binding = lookup(local);
        if (binding?.kind === "api") {
          notifyApiUsage(el, binding.api, "reexport");
        } else if (binding?.kind === "module") {
          const starApi = spec.resolveStarReexport?.(binding.module);
          if (starApi) notifyApiUsage(el, starApi, "reexport");
        }
      }
      return;
    }

    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      return;
    }

    if (ts.isVariableDeclaration(node)) {
      bindVariableDeclaration(node);
      return;
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      visitFunctionLike(node);
      return;
    }

    if (ts.isBlock(node)) {
      scopes.push(new Map());
      try {
        predeclareScope(node.statements);
        for (const stmt of node.statements) visit(stmt);
      } finally {
        scopes.pop();
      }
      return;
    }

    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      scopes.push(new Map());
      try {
        ts.forEachChild(node, visit);
      } finally {
        scopes.pop();
      }
      return;
    }

    if (ts.isCatchClause(node)) {
      const catchScope = new Map();
      if (node.variableDeclaration) {
        bindPatternIdentifiers(node.variableDeclaration.name, catchScope, null);
      }
      scopes.push(catchScope);
      try {
        visit(node.block);
      } finally {
        scopes.pop();
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      // Trigger `onModuleLoad` for standalone `require("mod")` / `import("mod")`.
      resolveModuleExpr(node);

      const callee = unwrapExpression(node.expression);
      let apiInfo;
      if (callee && ts.isIdentifier(callee)) {
        const binding = lookup(callee.text);
        if (binding?.kind === "api") apiInfo = binding.api;
      } else if (callee) {
        const member = resolveMemberInfo(callee);
        if (member?.kind === "api") apiInfo = member.api;
      }
      if (apiInfo) {
        handledNodes.add(callee);
        notifyApiUsage(node, apiInfo, "call");
      }
      // Continue traversing children (especially call arguments and nested calls).
      ts.forEachChild(node, visit);
      return;
    }

    if (
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      !handledNodes.has(node) &&
      !isCalleeOfCall(node) &&
      !isTypeofOperand(node)
    ) {
      const member = resolveMemberInfo(node);
      if (member?.kind === "api") {
        handledNodes.add(node);
        notifyApiUsage(node, member.api, "escape");
        return;
      }
    }

    if (
      ts.isIdentifier(node) &&
      !handledNodes.has(node) &&
      !isDeclarationName(node) &&
      !isCalleeOfCall(node) &&
      !isTypeofOperand(node)
    ) {
      const binding = lookup(node.text);
      if (binding?.kind === "api") {
        handledNodes.add(node);
        notifyApiUsage(node, binding.api, "escape");
        return;
      }
    }

    ts.forEachChild(node, visit);
  };

  predeclareScope(sourceFile.statements);
  for (const statement of sourceFile.statements) {
    visit(statement);
  }
}
