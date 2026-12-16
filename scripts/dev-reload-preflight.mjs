import { statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join, relative, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = process.argv[2];

function isWorkspaceSource(path) {
  const fromRoot = relative(root, path);
  return (
    !isAbsolute(fromRoot) &&
    !fromRoot.startsWith("..") &&
    !fromRoot.split(/[\\/]/).includes("node_modules")
  );
}

try {
  const { build } = await import("esbuild");
  await build({
    absWorkingDir: root,
    entryPoints: [join(root, "packages/server/src/index.ts")],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    conditions: ["source"],
    logLevel: "silent",
    plugins: [
      {
        name: "dev-backend-node-resolution",
        setup(builder) {
          builder.onResolve({ filter: /^[^.]/ }, (args) => {
            if (!args.importer || isAbsolute(args.path)) return;
            if (isBuiltin(args.path))
              return { path: args.path, external: true };
            try {
              const parent = pathToFileURL(args.importer);
              const imported =
                args.kind === "require-call" || args.kind === "require-resolve"
                  ? createRequire(parent).resolve(args.path)
                  : fileURLToPath(import.meta.resolve(args.path, parent.href));
              // import.meta.resolve can return a URL for a nonexistent target.
              if (!statSync(imported).isFile())
                throw new Error("Expected a file");
              if (isWorkspaceSource(imported)) return { path: imported };
              return { path: args.path, external: true };
            } catch {
              return { errors: [{ text: `Cannot resolve "${args.path}"` }] };
            }
          });
        },
      },
    ],
  });
} catch (cause) {
  const first = cause.errors?.[0];
  const at = first?.location;
  const detail = first?.text ?? cause.message;
  console.error(at ? `${at.file}:${at.line}: ${detail}` : detail);
  process.exitCode = 1;
}
