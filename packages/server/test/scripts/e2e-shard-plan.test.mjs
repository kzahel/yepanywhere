import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { specsOutsideDefaultSuite } from "../../../client/e2e/specs-outside-default-suite.mjs";
import {
  listSpecFiles,
  planShards,
} from "../../../../scripts/e2e-shard-plan.mjs";

describe("E2E shard plan", () => {
  it("runs every default-suite spec once and none another configuration owns", () => {
    const files = listSpecFiles();
    const planned = planShards(files, {}, 4).flatMap((shard) => shard.files);
    expect(planned.sort()).toEqual(files);
    expect(files).toContain("ws-secure.spec.ts");
    for (const file of files)
      expect(specsOutsideDefaultSuite).not.toContain(basename(file));
  });

  it("weighs an unrecorded spec at the recorded median", () => {
    const [shard] = planShards(["new", "a"], { a: 1, b: 5, c: 90 }, 1);
    expect(shard.load).toBe(6);
  });
});
