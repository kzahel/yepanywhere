import { readFileSync } from "node:fs";

type ExportTarget = { import?: string; default?: string };

const sharedExports: Record<string, ExportTarget> = JSON.parse(
  readFileSync(
    new URL("../packages/shared/package.json", import.meta.url),
    "utf8",
  ),
).exports;

/** The built file one shared specifier names, relative to shared's dist/. */
function sharedDistPath(subpath: string | undefined): string {
  const key = subpath ? `./${subpath}` : ".";
  let target = sharedExports[key];
  let wildcard = "";
  if (!target) {
    for (const [pattern, candidate] of Object.entries(sharedExports)) {
      if (!pattern.endsWith("/*") || !key.startsWith(pattern.slice(0, -1)))
        continue;
      target = candidate;
      wildcard = key.slice(pattern.length - 1);
      break;
    }
  }
  const file = target?.import ?? target?.default;
  if (!file?.startsWith("./dist/"))
    throw new Error(
      `@yep-anywhere/shared does not export ${key} as a built module`,
    );
  return file.slice("./dist/".length).replace("*", () => wildcard);
}

/**
 * Rewrite complete quoted module specifiers, including nested/dotted names.
 * The published bundle has no package resolution for shared, so each target
 * comes from shared's own exports map; an unexported subpath fails the build.
 */
export function rewriteSharedImports(
  content: string,
  relativeEntry: string,
): string {
  return content.replace(
    /\b(from\s+|import\s*\(\s*|import\s*)(["'])@yep-anywhere\/shared(?:\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*))?\2/g,
    (_match, prefix: string, quote: string, subpath: string | undefined) => {
      const target = relativeEntry.replace(/index\.js$/, () =>
        sharedDistPath(subpath),
      );
      return `${prefix}${quote}${target}${quote}`;
    },
  );
}
