#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MIN_CEILING_DROP } from "./lib/quality-ceiling.mjs";

/**
 * Git merge driver for scripts/quality-ceilings.json, so a ceiling changed on
 * two branches never leaves a merge or rebase stopped. The result can still be
 * too strict or too loose; `pnpm lint` says so afterwards. Setup:
 * docs/development/local-development.md
 */

/**
 * Always one side's ceiling, never a sum of both changes: a ceiling is set
 * loosely, so the size of a change to it does not measure any improvement.
 */
function mergeCeiling(base, ours, theirs) {
  if (!ours || !theirs) return ours ?? theirs;
  if (!base || theirs.ceiling === base.ceiling) return ours;
  if (ours.ceiling === base.ceiling) return theirs;
  const [low, high] = [ours, theirs].sort((a, b) => a.ceiling - b.ceiling);
  if (high.ceiling < base.ceiling) {
    // Both lowered it. Another step down must be a full one to be valid.
    return low.ceiling <= high.ceiling * (1 - MIN_CEILING_DROP) ? low : high;
  }
  return low.ceiling > base.ceiling ? high : low;
}

function mergeExemptions(base, ours, theirs) {
  const key = ({ check, file }) => `${check} ${file}`;
  const index = (list) => new Map(list.map((entry) => [key(entry), entry]));
  const [before, left, right] = [base, ours, theirs].map(index);
  return [...new Set([...left.keys(), ...right.keys()])]
    .sort()
    .flatMap((id) => {
      const [was, a, b] = [before.get(id), left.get(id), right.get(id)];
      if (a && b) return [a.reason === was?.reason ? b : a];
      // On one side only: dropped by the other if it was there before.
      return was ? [] : [a ?? b];
    });
}

export function mergeCeilings(base, ours, theirs) {
  const names = new Set([
    ...Object.keys(ours.ceilings),
    ...Object.keys(theirs.ceilings),
  ]);
  return {
    ...ours,
    ceilings: Object.fromEntries(
      [...names].map((name) => [
        name,
        mergeCeiling(
          base.ceilings?.[name],
          ours.ceilings[name],
          theirs.ceilings[name],
        ),
      ]),
    ),
    exemptions: mergeExemptions(
      base.exemptions ?? [],
      ours.exemptions,
      theirs.exemptions,
    ),
  };
}

/** One line for each ceiling both sides changed, with every value involved. */
export function describeChoices(base, ours, theirs, merged) {
  return Object.keys(merged.ceilings).flatMap((name) => {
    const [before, a, b, chosen] = [base, ours, theirs, merged].map(
      (config) => config.ceilings?.[name]?.ceiling,
    );
    if (a === b || a === before || b === before) return [];
    return [
      `quality-ceilings: ${name} was ${before}, became ${a} on one side and ${b} on the other; kept ${chosen} without measuring the merged code`,
    ];
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [basePath, oursPath, theirsPath] = process.argv.slice(2);
  const read = (file) => JSON.parse(readFileSync(file, "utf8") || "{}");
  const inputs = [basePath, oursPath, theirsPath].map(read);
  const merged = mergeCeilings(...inputs);
  for (const line of describeChoices(...inputs, merged)) console.error(line);
  // Git takes the result from the file it passed for our side.
  writeFileSync(oursPath, `${JSON.stringify(merged, null, 2)}\n`);
}
