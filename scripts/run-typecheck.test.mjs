import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectProjects,
  parseTscScript,
  resolveConcurrency,
  runTasks,
  SLOWEST_PROJECTS,
} from "./run-typecheck.mjs";

const script = fileURLToPath(new URL("./run-typecheck.mjs", import.meta.url));

const nodeTask = (label, source) => ({
  label,
  command: process.execPath,
  args: ["-e", source],
});

describe("collectProjects", () => {
  const labels = collectProjects().map(({ label }) => label);

  it("covers every project of the original sequential gate once", () => {
    for (const expected of [
      "packages/client/tsconfig.json",
      "packages/client/tsconfig.e2e.json",
      "packages/client/tsconfig.tools.json",
      "packages/desktop/tsconfig.json",
      "packages/desktop/tsconfig.node.json",
      "packages/push-broker/tsconfig.json",
      "packages/push-broker/tsconfig.test.json",
      "packages/relay/tsconfig.json",
      "packages/relay/tsconfig.test.json",
      "packages/server/tsconfig.json",
      "packages/server/tsconfig.agent-api-eval.json",
      "packages/server/tsconfig.test.json",
      "packages/server/tsconfig.tool-display-tests.json",
      "packages/shared/tsconfig.json",
      "packages/shared/tsconfig.test.json",
      "scripts/tsconfig.ci.json",
    ]) {
      assert.ok(labels.includes(expected), `missing ${expected}`);
    }
    assert.equal(new Set(labels).size, labels.length);
  });

  it("starts the slowest projects first", () => {
    assert.deepEqual(
      labels.slice(0, SLOWEST_PROJECTS.length),
      SLOWEST_PROJECTS,
    );
  });
});

describe("parseTscScript", () => {
  it("splits chained compiler commands", () => {
    assert.deepEqual(
      parseTscScript("x", "tsc -p a.json --noEmit && tsc -p b.json"),
      [
        ["-p", "a.json", "--noEmit"],
        ["-p", "b.json"],
      ],
    );
  });

  it("rejects a step it would otherwise drop", () => {
    assert.throws(
      () =>
        parseTscScript("tools:typecheck", "tsc -p a.json && node check.mjs"),
      /tools:typecheck: .*node check\.mjs/,
    );
  });
});

describe("resolveConcurrency", () => {
  const GiB = 1024 ** 3;

  it("is bounded by cores, memory and a fixed ceiling", () => {
    assert.equal(resolveConcurrency("", 14, 64 * GiB), 6);
    assert.equal(resolveConcurrency("", 2, 64 * GiB), 2);
    assert.equal(resolveConcurrency("", 14, 8 * GiB), 2);
    assert.equal(resolveConcurrency("", 14, 2 * GiB), 1);
  });

  it("honors an explicit value and rejects an invalid one", () => {
    assert.equal(resolveConcurrency("9", 2, 2 * GiB), 9);
    assert.throws(() => resolveConcurrency("0"), /positive integer/);
    assert.throws(() => resolveConcurrency("fast"), /positive integer/);
  });
});

describe("command line", () => {
  it("explains an invalid concurrency without a stack trace", () => {
    const result = spawnSync(process.execPath, [script], {
      env: { ...process.env, YEP_TYPECHECK_CONCURRENCY: "fast" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(
      result.stderr.trim(),
      "[typecheck] YEP_TYPECHECK_CONCURRENCY must be a positive integer, got: fast",
    );
  });
});

describe("runTasks", () => {
  it("runs everything and reports each failure with its own output", async () => {
    const lines = [];
    const failed = await runTasks(
      [
        nodeTask("types", "console.log('a.ts: error'); process.exitCode = 2"),
        nodeTask("clean", "console.log('unused')"),
        { label: "absent", command: "yep-no-such-command" },
      ],
      1,
      (line) => lines.push(line),
    );
    assert.deepEqual(failed, ["types", "absent"]);
    assert.match(lines[0], /FAIL types/);
    assert.equal(lines[1], "a.ts: error");
    assert.match(lines[2], /ok +clean/);
    assert.match(lines[3], /FAIL absent/);
    assert.match(lines[4], /Failed to start/);
    assert.equal(lines.length, 5);
  });

  it("accepts a limit far above the number of tasks", async () => {
    const failed = await runTasks([nodeTask("a", "")], 1e12, () => {});
    assert.deepEqual(failed, []);
  });

  it("fills its slots without exceeding the limit", async () => {
    const events = [];
    await runTasks(
      ["a", "b", "c"].map((label) => ({
        ...nodeTask(label, ""),
        // Read once, when the task is spawned.
        get command() {
          events.push("start");
          return process.execPath;
        },
      })),
      2,
      () => events.push("end"),
    );
    assert.deepEqual(events.slice(0, 4), ["start", "start", "end", "start"]);
    assert.equal(events.length, 6);
  });
});
