import { spawnSync } from "node:child_process";

const documentedExceptions = new Map([
  ["https://github.com/advisories/GHSA-fc5q-39xc-vjpf", "picomatch"],
  ["https://github.com/advisories/GHSA-4x64-245j-54h4", "css-what"],
  ["https://github.com/advisories/GHSA-2xp8-p559-r942", "css-what"],
  ["https://github.com/advisories/GHSA-9j36-46c5-8qff", "css-what"],
  ["https://github.com/advisories/GHSA-42h4-gpjh-8xhf", "domutils"],
  ["https://github.com/advisories/GHSA-qx47-vpjg-465w", "domutils"],
  ["https://github.com/advisories/GHSA-f3vc-4w2g-4762", "domutils"],
  ["https://github.com/advisories/GHSA-5pwf-qwq7-cwxj", "domutils"],
  ["https://github.com/advisories/GHSA-pvqx-4ghw-x6gp", "domutils"],
  ["https://github.com/advisories/GHSA-67qx-9g9r-35qr", "domutils"],
]);
const audit = spawnSync("npm", ["audit", "--package-lock-only", "--json"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});

function matchedDocumentedExceptions(output) {
  try {
    const report = JSON.parse(output);
    if (report.error || report.auditReportVersion !== 2) return null;
    const findings = Object.entries(report.vulnerabilities);
    if (findings.length !== report.metadata.vulnerabilities.total) return null;

    // npm repeats the finding under every affected parent. Parent links are
    // package names. Only advisory objects identify independent findings.
    const advisories = findings.flatMap(([, { via }]) => via);
    const directAdvisories = advisories.filter(
      (item) => typeof item !== "string",
    );
    if (directAdvisories.length === 0) return null;

    const matched = new Set();
    for (const item of advisories) {
      if (typeof item === "string") {
        if (!Object.hasOwn(report.vulnerabilities, item)) return null;
        continue;
      }
      const expectedPackage = documentedExceptions.get(item?.url);
      if (!expectedPackage || item?.name !== expectedPackage) return null;
      matched.add(item.url.split("/").pop());
    }
    return [...matched].sort();
  } catch {
    return null;
  }
}

if (audit.error) console.error(audit.error.message);
const matched =
  audit.status === 1 && !audit.error
    ? matchedDocumentedExceptions(audit.stdout)
    : null;
if (matched) {
  console.log(
    `Website audit passed with documented exception(s): ${matched.join(", ")}.`,
  );
} else {
  if (audit.stdout) process.stdout.write(audit.stdout);
  process.exitCode = audit.status ?? 1;
}
