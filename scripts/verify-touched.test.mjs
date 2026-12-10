import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyTouchedFiles,
  collectPrePushRanges,
} from "./verify-touched.mjs";

describe("classifyTouchedFiles", () => {
  it("skips all commands for markdown-only edits", () => {
    const plan = classifyTouchedFiles([
      "DEVELOPMENT.md",
      "topics/e2e-testing.md",
      "gaps/e2e-suite-wall-time.md",
    ]);
    assert.deepEqual(plan.commands, []);
    assert.equal(plan.needsTypecheck, false);
  });

  it("runs Biome, typecheck, and client tests for client source edits", () => {
    const plan = classifyTouchedFiles([
      "packages/client/src/contexts/ClientSummarySourceBinding.tsx",
    ]);
    assert.equal(plan.needsTypecheck, true);
    assert.deepEqual(plan.packages, ["client"]);
    assert.equal(plan.commands.length, 3);
    assert.equal(plan.commands[1].command, "pnpm");
    assert.deepEqual(plan.commands[1].args, ["typecheck"]);
    assert.deepEqual(plan.commands[2].args, [
      "--dir",
      "packages/client",
      "test",
    ]);
  });

  it("expands shared edits to test shared, client, and server", () => {
    const plan = classifyTouchedFiles(["packages/shared/src/types.ts"]);
    assert.equal(plan.needsTypecheck, true);
    assert.deepEqual(
      plan.commands.slice(2).map((step) => step.args),
      [
        ["--dir", "packages/shared", "test"],
        ["--dir", "packages/client", "test"],
        [
          "--dir",
          "packages/server",
          "test",
          "--exclude",
          "test/native-provider/**",
        ],
      ],
    );
  });

  it("includes native-provider server tests when native-provider tests are touched", () => {
    const plan = classifyTouchedFiles([
      "packages/server/test/native-provider/foo.test.ts",
    ]);
    assert.deepEqual(plan.commands[2].args, [
      "--dir",
      "packages/server",
      "test",
    ]);
  });

  it("typechecks touched e2e specs without triggering client unit tests", () => {
    const plan = classifyTouchedFiles([
      "packages/client/e2e/multi-host-workspace.spec.ts",
    ]);
    assert.equal(plan.needsTypecheck, true);
    assert.deepEqual(plan.packages, []);
    assert.deepEqual(plan.e2eSpecs, [
      "packages/client/e2e/multi-host-workspace.spec.ts",
    ]);
  });

  it("honors typecheckOnly mode", () => {
    const plan = classifyTouchedFiles(
      ["packages/client/src/App.tsx", "site/src/pages/index.astro"],
      { typecheckOnly: true, includeNativeProviders: false },
    );
    assert.equal(plan.needsTypecheck, true);
    assert.equal(plan.commands.length, 2);
  });
});

describe("collectPrePushRanges", () => {
  it("parses remote..local ranges and ignores branch deletions", () => {
    const ranges = collectPrePushRanges(
      [
        "refs/heads/main aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "(delete) 0000000000000000000000000000000000000000 refs/heads/old cccccccccccccccccccccccccccccccccccccccc",
      ].join("\n"),
    );
    assert.deepEqual(ranges, [
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb..aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]);
  });
});
