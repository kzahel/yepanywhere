// @vitest-environment node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Report = {
  testResults: {
    name: string;
    status: string;
    message: string;
    assertionResults: {
      fullName: string;
      status: string;
      failureMessages: string[];
    }[];
  }[];
};

const clientRoot = path.resolve(import.meta.dirname, "..");
const vitestBin = path.join(
  path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

/** Runs the fixture cases under the real setup file. */
function runCases(): Map<string, Report["testResults"][number]> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
  );
  const { stdout, stderr } = spawnSync(
    process.execPath,
    [
      vitestBin,
      "run",
      "--config=test/fixtures/unasserted-diagnostics/vitest.config.ts",
      "--reporter=json",
      "--silent",
    ],
    { cwd: clientRoot, env, encoding: "utf8" },
  );
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error(`no report from the fixture run:\n${stderr}`);
  const report = JSON.parse(stdout.slice(start)) as Report;
  return new Map(
    report.testResults.map((file) => [
      path.basename(file.name, ".cases.tsx"),
      file,
    ]),
  );
}

// The case is one nested Vitest run: about 1s locally, and killed at Vitest's
// 5s default on a loaded CI runner (run 51750708329). 4x that limit.
const FIXTURE_RUN_TIMEOUT_MS = 20_000;

describe("unasserted diagnostics gate", () => {
  it("fails exactly the test or file that emitted one", {
    timeout: FIXTURE_RUN_TIMEOUT_MS,
  }, () => {
    const files = runCases();

    const tests = files.get("tests")?.assertionResults ?? [];
    expect(tests).toHaveLength(11);
    for (const { fullName, status, failureMessages } of tests) {
      const fails = fullName.includes("fails");
      expect(status, fullName).toBe(fails ? "failed" : "passed");
      if (!fails) continue;
      expect(failureMessages, fullName).toHaveLength(1);
      expect(failureMessages[0], fullName).toContain("unasserted diagnostic:");
    }

    // No test owns these, so the file fails and names where they came from.
    for (const [file, emission] of [
      [
        "teardown",
        "(outside a test, after passes) componentWillMount has been renamed",
      ],
      ["late", "(after starts late work) An update to Counter"],
    ] as const) {
      const result = files.get(file);
      expect(result?.status, file).toBe("failed");
      expect(result?.message, file).toContain(emission);
      expect(
        result?.assertionResults.every(({ status }) => status === "passed"),
        file,
      ).toBe(true);
    }
  });
});
