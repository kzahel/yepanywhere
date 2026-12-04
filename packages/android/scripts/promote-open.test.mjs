import assert from "node:assert/strict";
import test from "node:test";
import { promoteOpen } from "./promote-open.mjs";

const sourceCommit = "a".repeat(40);
const sha256 = "b".repeat(64);
const candidate = {
  name: `ci ${sourceCommit}`,
  status: "completed",
  versionCodes: ["82001"],
  releaseNotes: [{ language: "en-US", text: "New tab controls." }],
};
const previous = { status: "completed", versionCodes: ["71601"] };

function fixture({
  open = [previous],
  internal = [candidate],
  hash = sha256,
} = {}) {
  const calls = [];
  const request = async (url, options) => {
    const target = new URL(url);
    const path = target.pathname.split("/edits")[1];
    const action = `${options.method} ${path}${target.search}`;
    calls.push({ action, body: options.body });
    assert.match(target.pathname, /applications\/com\.yepanywhere\.mobile\//);
    switch (action) {
      case "POST ":
        return Response.json({ id: "owned-edit" });
      case "GET /owned-edit/tracks":
        return Response.json({
          tracks: [
            { track: "internal", releases: internal },
            { track: "beta", releases: open },
            { track: "production", releases: [] },
          ],
        });
      case "GET /owned-edit/bundles":
        return Response.json({
          bundles: [{ versionCode: 82001, sha256: hash }],
        });
      case "PUT /owned-edit/tracks/beta":
      case "POST /owned-edit:validate":
      case "POST /owned-edit:commit?changesNotSentForReview=false":
        return Response.json({});
      case "DELETE /owned-edit":
        return new Response(null, { status: 204 });
      default:
        assert.fail(`Unexpected API request: ${action}`);
    }
  };
  return {
    calls,
    run: () =>
      promoteOpen({
        token: "fixture",
        versionCode: 82001,
        sourceCommit,
        sha256,
        request,
      }),
  };
}

test("submits the exact existing bundle to beta and asks Play to send it for review", async () => {
  const { calls, run } = fixture();
  assert.deepEqual(await run(), {
    status: "submitted",
    track: "beta",
    versionCode: 82001,
    sourceCommit,
    sha256,
  });
  assert.deepEqual(
    calls.slice(3).map(({ action }) => action),
    [
      "PUT /owned-edit/tracks/beta",
      "POST /owned-edit:validate",
      "POST /owned-edit:commit?changesNotSentForReview=false",
    ],
  );
  assert.deepEqual(JSON.parse(calls[3].body), {
    track: "beta",
    releases: [candidate],
  });
});

test("an observed repeat abandons the edit without resubmitting", async () => {
  const { calls, run } = fixture({ open: [candidate] });
  assert.equal((await run()).status, "already_committed");
  assert.deepEqual(
    calls.slice(3).map(({ action }) => action),
    ["DELETE /owned-edit"],
  );
});

test("rejects wrong source, wrong signed bytes and an existing newer or pending release", async () => {
  for (const setup of [
    { internal: [{ ...candidate, name: "ci another source" }] },
    { hash: "c".repeat(64) },
    { open: [{ ...previous, versionCodes: ["82002"] }] },
    { open: [{ ...previous, status: "draft" }] },
  ]) {
    const { calls, run } = fixture(setup);
    await assert.rejects(run());
    assert.equal(calls.at(-1).action, "DELETE /owned-edit");
    assert.ok(!calls.some(({ action }) => action.startsWith("PUT ")));
  }
});
