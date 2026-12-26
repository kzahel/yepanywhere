import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createLayer2Fixture,
  isPopulationId,
  planLayer2Fixture,
} from "./layer2-fixture.mjs";
import { LAYER2_PROVIDERS, TIER1_PROVIDERS } from "./layer2-native-stores.mjs";
import { nativeRoots } from "./layer2-server.mjs";

const PROFILE = {
  seed: "test",
  projects: 3,
  historyMiB: [1, 2],
  fillerBytes: 16384,
};

test("two populations offer their clients exactly the same sessions", () => {
  const small = planLayer2Fixture(PROFILE, 14);
  const large = planLayer2Fixture(PROFILE, 700);
  assert.deepEqual(planLayer2Fixture(PROFILE, 14), small);
  assert.deepEqual(large.selected, small.selected);
  assert.equal(large.selectedDigest, small.selectedDigest);
  assert.notEqual(large.digest, small.digest);
  const perProvider = Map.groupBy(large.population, (s) => s.provider);
  assert.deepEqual([...perProvider.keys()], LAYER2_PROVIDERS);
  for (const sessions of perProvider.values())
    assert.equal(sessions.length, 100);
  for (const role of ["detail", "append"])
    assert.deepEqual(
      small.selected.filter((s) => s.role === role).map((s) => s.provider),
      LAYER2_PROVIDERS,
    );
  assert.deepEqual(
    small.selected.filter((s) => s.role === "history").map((s) => s.provider),
    TIER1_PROVIDERS,
  );
});

test("unrelated sessions are older than selected ones and told apart", () => {
  const { population, selected } = planLayer2Fixture(PROFILE, 700);
  assert.ok(
    Math.max(...selected.map((s) => s.ageMinutes)) <
      Math.min(...population.map((s) => s.ageMinutes)),
  );
  assert.ok(population.every((s) => isPopulationId(s.nativeId)));
  assert.ok(!selected.some((s) => isPopulationId(s.nativeId)));
  const ids = [...population, ...selected].map((s) => s.nativeId);
  assert.equal(new Set(ids).size, ids.length);
});

async function filesHolding(root, text) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  const held = await Promise.all(
    files.map(async (file) => (await readFile(file)).includes(text)),
  );
  return files.filter((_, index) => held[index]);
}

test("each provider's sessions and appends land in its own store", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "layer2-fixture-")),
  );
  let fixture;
  try {
    const plan = planLayer2Fixture(PROFILE, 14);
    const now = Date.parse("2026-12-01T00:00:00Z");
    fixture = await createLayer2Fixture(root, PROFILE, plan, now);
    const roots = nativeRoots(fixture.home);
    assert.deepEqual(new Set(Object.keys(roots)), new Set(LAYER2_PROVIDERS));
    for (const provider of LAYER2_PROVIDERS) {
      const marker = `appended-to-${provider}`;
      await fixture.selected
        .get(`append-${provider}`)
        .appendReply(marker, "a reply", now);
      const holding = await filesHolding(fixture.home, marker);
      assert.ok(holding.length > 0, `${provider} stored its append`);
      for (const file of holding)
        assert.ok(file.startsWith(roots[provider] + path.sep), file);
      const seeded = await filesHolding(
        roots[provider],
        `detail-${provider}-b`,
      );
      assert.ok(seeded.length > 0, `${provider} stored its seeded history`);
    }
    const install = JSON.parse(
      await readFile(path.join(fixture.dataDir, "install.json"), "utf8"),
    );
    assert.equal(install.catalogFamilies.length, LAYER2_PROVIDERS.length);
  } finally {
    fixture?.stores.close();
    await rm(root, { recursive: true, force: true });
  }
});
