/**
 * Keeps ignored dependency advisories matched to their recorded reasons.
 *
 * Without arguments: every ignored advisory has a row, with a dated recheck,
 * under "Known-unreachable advisories" in docs/development/dependencies.md,
 * and every row is still ignored somewhere. Runs offline, in `pnpm lint`.
 *
 * With --live: audits as if nothing were ignored, then lists one place where
 * each exception still applies and which ones match nothing (withdrawn, narrowed
 * or upgraded past). Start a re-audit here; the recorded rechecks do the rest.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOC = "docs/development/dependencies.md";
const WORKSPACE = "pnpm-workspace.yaml";
const SITE = "scripts/audit-site-dependencies.mjs";
const IGNORES = /^auditConfig:\n {2}ignoreGhsas:\n((?: {4}- .*\n)*)/m;
const GHSA = /GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}/g;

const ids = (text) => new Set(text.match(GHSA) ?? []);

/** What is wrong with the record, one line each. */
export function exceptionProblems({ doc, workspace, site }) {
  const section = doc
    .split("### Known-unreachable advisories\n")[1]
    ?.split("\nAnything not on this list")[0];
  const [header, , ...rows] =
    section?.split("\n").filter((line) => line.startsWith("|")) ?? [];
  const cells = (row) =>
    row
      .split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((cell) => cell.trim());
  const recheck = header ? cells(header).indexOf("Recheck") : -1;
  if (recheck < 0) return [`${DOC}: no advisory table with a Recheck column`];

  const problems = [];
  const documented = new Set();
  for (const row of rows) {
    const columns = cells(row);
    const advisories = ids(columns[0]);
    const name = [...advisories].join(", ") || columns[0];
    for (const id of advisories) documented.add(id);
    if (!/`[^`]+`/.test(columns[recheck] ?? ""))
      problems.push(`${DOC}: ${name} has no command in Recheck`);
    if (!/\b20\d\d-\d\d-\d\d\b/.test(columns[recheck] ?? ""))
      problems.push(`${DOC}: ${name} has no date in Recheck`);
  }
  const ignored = new Set();
  for (const [file, list] of [
    [WORKSPACE, ids(IGNORES.exec(workspace)?.[1] ?? "")],
    [SITE, ids(site)],
  ])
    for (const id of list) {
      ignored.add(id);
      if (!documented.has(id))
        problems.push(`${file}: ${id} is ignored without a row in ${DOC}`);
    }
  for (const id of documented)
    if (!ignored.has(id))
      problems.push(`${DOC}: ${id} has a row but is not ignored`);
  return problems;
}

function auditJson(command, args, cwd) {
  const { stdout, error } = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
    shell: process.platform === "win32",
  });
  if (error) throw error;
  const report = JSON.parse(stdout);
  if (report.error) throw new Error(JSON.stringify(report.error));
  return report;
}

/** Advisory id to the places it is found, with no ignore applied. */
function workspaceFindings(workspace) {
  const copy = mkdtempSync(join(tmpdir(), "ya-audit-"));
  try {
    const files = spawnSync(
      "git",
      ["ls-files", "--", "*package.json", "pnpm-lock.yaml"],
      { cwd: root, encoding: "utf8" },
    );
    for (const file of files.stdout.split("\n").filter(Boolean)) {
      mkdirSync(dirname(join(copy, file)), { recursive: true });
      cpSync(join(root, file), join(copy, file));
    }
    writeFileSync(join(copy, WORKSPACE), workspace.replace(IGNORES, ""));
    const { advisories } = auditJson("pnpm", ["audit", "--json"], copy);
    return new Map(
      Object.values(advisories).map((advisory) => [
        advisory.github_advisory_id,
        advisory.findings.flatMap(({ paths }) => paths),
      ]),
    );
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

function siteFindings() {
  const { vulnerabilities } = auditJson(
    "npm",
    ["audit", "--package-lock-only", "--json"],
    join(root, "site"),
  );
  const found = new Map();
  for (const { nodes, via } of Object.values(vulnerabilities))
    for (const advisory of via)
      if (typeof advisory !== "string")
        for (const id of ids(advisory.url)) found.set(id, nodes);
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = (file) => readFileSync(join(root, file), "utf8");
  const workspace = read(WORKSPACE);
  const site = read(SITE);
  const problems = exceptionProblems({ doc: read(DOC), workspace, site });
  if (process.argv.includes("--live"))
    for (const [file, list, found] of [
      [
        WORKSPACE,
        ids(IGNORES.exec(workspace)?.[1] ?? ""),
        workspaceFindings(workspace),
      ],
      [SITE, ids(site), siteFindings()],
    ]) {
      console.log(`${file}:`);
      for (const id of list) {
        const places = found.get(id);
        console.log(`  ${id}  ${places?.join("; ") ?? "matches nothing"}`);
        if (!places)
          problems.push(`${file}: ${id} matches nothing now; remove it`);
      }
      for (const [id, places] of found)
        if (!list.has(id))
          problems.push(`${file}: ${id} is untriaged (${places.join("; ")})`);
    }
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  else console.log("Audit exceptions: every ignore has a recheckable reason.");
}
