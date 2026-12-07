import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  checkImages,
  loadListing,
  parseListing,
  pngInfo,
} from "./play-listing.mjs";
import { publishProduction } from "./publish-production.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bundle = Buffer.from("owned signed bundle fixture");
const sha256 = hash(bundle);
const sourceCommit = "a".repeat(40);
const listing = {
  title: "Yep Anywhere",
  shortDescription: "Short",
  fullDescription: "Full",
};
const image = (name) => {
  const bytes = Buffer.from(name);
  return { name, bytes, sha256: hash(bytes) };
};
const images = {
  icon: [image("icon")],
  featureGraphic: [image("feature")],
  phoneScreenshots: [image("one"), image("two")],
};
const remoteImages = (files) => ({
  images: files.map((file, index) => ({
    id: String(index),
    sha256: file.sha256,
  })),
});

// A Play edit API holding tracks, bundles and the en-US listing.
function fakePlay({
  tracks = [
    { track: "production", releases: [] },
    {
      track: "beta",
      releases: [{ status: "completed", versionCodes: ["73501"] }],
    },
  ],
  bundles = [],
  remoteListing = listing,
  remote = images,
  storedSha256 = (bytes) => hash(bytes),
  failAt,
} = {}) {
  const calls = [];
  const request = async (url, options) => {
    const { pathname, search } = new URL(url);
    const path = pathname.split("/edits")[1];
    const action = `${options.method} ${path}`;
    calls.push({
      action,
      search,
      body: options.body,
      headers: options.headers,
    });
    assert.equal(options.headers.Authorization, "Bearer test-token");
    if (action === failAt)
      return Response.json(
        { error: { message: "Rejected by fixture" } },
        { status: 403 },
      );
    const imageType = /^\/owned-edit\/listings\/en-US\/(\w+)$/.exec(path)?.[1];
    if (action === "POST ") return Response.json({ id: "owned-edit" });
    if (action === "GET /owned-edit/tracks") return Response.json({ tracks });
    if (action === "GET /owned-edit/bundles") return Response.json({ bundles });
    if (action === "POST /owned-edit/bundles")
      return Response.json({
        versionCode: 75101,
        sha256: storedSha256(options.body),
      });
    if (action === "GET /owned-edit/listings/en-US")
      return remoteListing
        ? Response.json({ language: "en-US", ...remoteListing })
        : new Response("missing", { status: 404 });
    if (imageType && options.method === "GET")
      return Response.json(remoteImages(remote[imageType]));
    if (imageType && options.method === "POST")
      return Response.json({ image: { sha256: storedSha256(options.body) } });
    if (options.method === "DELETE" && path === "/owned-edit")
      return new Response(null, { status: 204 });
    return Response.json({});
  };
  const run = (overrides = {}) =>
    publishProduction({
      token: "test-token",
      bundle,
      versionCode: 75101,
      versionName: "0.1.5",
      sourceCommit,
      releaseNotes: "Notes",
      store: { listing, images },
      request,
      ...overrides,
    });
  const writes = () =>
    calls
      .map((call) => call.action)
      .filter((action) => !action.startsWith("GET"));
  return { calls, run, writes };
}

test("submits the exact bundle to production at 100% and leaves an unchanged listing alone", async () => {
  const play = fakePlay();
  const receipt = await play.run();
  assert.equal(receipt.status, "submitted");
  assert.equal(receipt.sha256, sha256);
  assert.equal(receipt.listing.text, "unchanged");
  assert.equal(receipt.listing.phoneScreenshots.status, "unchanged");
  assert.deepEqual(play.writes(), [
    "POST ",
    "POST /owned-edit/bundles",
    "PUT /owned-edit/tracks/production",
    "POST /owned-edit:validate",
    "POST /owned-edit:commit",
  ]);
  const update = JSON.parse(
    play.calls.find(({ action }) => action.startsWith("PUT")).body,
  );
  assert.deepEqual(update, {
    track: "production",
    releases: [
      {
        name: "0.1.5",
        versionCodes: ["75101"],
        status: "completed",
        releaseNotes: [{ language: "en-US", text: "Notes" }],
      },
    ],
  });
  assert.equal(play.calls.at(-1).search, "?changesNotSentForReview=false");
});

test("writes only changed listing text and replaces only changed image types", async () => {
  const play = fakePlay({
    remoteListing: { ...listing, shortDescription: "Old" },
    remote: {
      ...images,
      phoneScreenshots: [
        images.phoneScreenshots[1],
        images.phoneScreenshots[0],
      ],
    },
  });
  const receipt = await play.run();
  assert.deepEqual(receipt.listing.text, ["shortDescription"]);
  assert.equal(receipt.listing.icon.status, "unchanged");
  assert.equal(receipt.listing.phoneScreenshots.status, "replaced");
  const writes = play.writes();
  assert.ok(writes.includes("PATCH /owned-edit/listings/en-US"));
  assert.deepEqual(
    writes.filter((action) => action.includes("/listings/en-US/")),
    [
      "DELETE /owned-edit/listings/en-US/phoneScreenshots",
      "POST /owned-edit/listings/en-US/phoneScreenshots",
      "POST /owned-edit/listings/en-US/phoneScreenshots",
    ],
  );
  const uploads = play.calls.filter(
    ({ action }) =>
      action === "POST /owned-edit/listings/en-US/phoneScreenshots",
  );
  assert.deepEqual(
    uploads.map(({ body }) => String(body)),
    ["one", "two"],
  );
  assert.equal(uploads[0].headers["Content-Type"], "image/png");
});

test("creates a missing listing and fails when Play stores different image bytes", async () => {
  const created = fakePlay({ remoteListing: null });
  await created.run();
  assert.ok(created.writes().includes("PUT /owned-edit/listings/en-US"));

  const play = fakePlay({
    remote: { ...images, icon: [] },
    storedSha256: () => "different",
  });
  await assert.rejects(play.run(), /different bytes for icon/);
  assert.equal(play.writes().at(-1), "DELETE /owned-edit");
  assert.ok(!play.writes().some((action) => action.endsWith(":commit")));
});

test("recognizes its own committed release on a retried publish job", async () => {
  const committed = {
    tracks: [
      {
        track: "production",
        releases: [
          { name: "0.1.5", status: "completed", versionCodes: ["75101"] },
        ],
      },
    ],
    bundles: [{ versionCode: 75101, sha256 }],
  };
  const play = fakePlay(committed);
  assert.equal((await play.run()).status, "already_committed");
  assert.deepEqual(play.writes(), ["POST ", "DELETE /owned-edit"]);

  const other = fakePlay({
    ...committed,
    bundles: [{ versionCode: 75101, sha256: "other" }],
  });
  await assert.rejects(other.run(), /other bytes/);
});

test("refuses stale codes, reused version names and mismatched bundles", async () => {
  for (const [setup, error] of [
    [
      {
        tracks: [
          { track: "production", releases: [] },
          { track: "beta", releases: [{ versionCodes: ["75102"] }] },
        ],
      },
      /newer version code 75102/,
    ],
    [
      {
        tracks: [
          {
            track: "production",
            releases: [{ name: "0.1.5", versionCodes: ["74001"] }],
          },
        ],
      },
      /already has 0.1.5/,
    ],
    [{ tracks: [{ track: "beta", releases: [] }] }, /no production track/],
    [{ bundles: [{ versionCode: 75101, sha256: "different" }] }, /SHA-256/],
    [{ storedSha256: () => "different" }, /SHA-256/],
  ]) {
    const play = fakePlay(setup);
    await assert.rejects(play.run(), error);
    assert.ok(
      !play
        .writes()
        .some((action) => action.startsWith("PUT /owned-edit/tracks")),
    );
    assert.equal(play.writes().at(-1), "DELETE /owned-edit");
  }
});

test("a rejected validation abandons the edit and reports Google's reason", async () => {
  const play = fakePlay({ failAt: "POST /owned-edit:validate" });
  await assert.rejects(play.run(), /HTTP 403: Rejected by fixture/);
  assert.equal(play.writes().at(-1), "DELETE /owned-edit");
  assert.ok(!play.writes().some((action) => action.endsWith(":commit")));
});

test("rejects invalid release identity before contacting Play", async () => {
  const play = fakePlay();
  for (const overrides of [
    { token: "" },
    { versionCode: 1002 },
    { versionCode: Number.NaN },
    { versionName: "0.1.5-ci.1.1" },
    { sourceCommit: "main" },
    { releaseNotes: "" },
    { releaseNotes: "x".repeat(501) },
  ])
    await assert.rejects(play.run(overrides));
  assert.equal(play.calls.length, 0);
});

test("the committed listing and graphics meet Play's limits", async () => {
  const store = await loadListing();
  assert.equal(store.listing.title, "Yep Anywhere");
  assert.ok(!store.listing.fullDescription.includes("Beta testing focus"));
  assert.ok(store.images.phoneScreenshots.length >= 2);
});

test("parses the description to the next heading or the end of the file", () => {
  const text =
    "Name: App\nGoogle Play short description: Short\n\nFull description:\n\nOne.\n\nTwo.";
  assert.equal(parseListing(text).fullDescription, "One.\n\nTwo.");
  assert.equal(
    parseListing(`${text}\n\nNotes:\n\nx`).fullDescription,
    "One.\n\nTwo.",
  );
  assert.throws(
    () => parseListing(text.replace("App", "A".repeat(31))),
    /title/,
  );
});

test("rejects graphics Play would refuse before any upload", () => {
  const png = (width, height, colorType = 2) => {
    const bytes = Buffer.alloc(33);
    Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
    bytes.write("IHDR", 12, "latin1");
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes[25] = colorType;
    return bytes;
  };
  const file = (name, bytes) => ({ name, bytes });
  const valid = {
    icon: [file("icon.png", png(512, 512, 6))],
    featureGraphic: [file("feature.png", png(1024, 500))],
    phoneScreenshots: [
      file("a.png", png(1080, 2400, 6)),
      file("b.png", png(1080, 2400)),
    ],
  };
  assert.equal(checkImages(valid), valid);
  assert.deepEqual(pngInfo(png(1, 2, 6)), { width: 1, height: 2, alpha: true });
  for (const [change, error] of [
    [
      { featureGraphic: [file("feature.png", png(1024, 500, 6))] },
      /with alpha/,
    ],
    [{ icon: [file("icon.png", png(1024, 1024))] }, /512 x 512/],
    [{ phoneScreenshots: valid.phoneScreenshots.slice(0, 1) }, /2 to 8/],
    [
      {
        phoneScreenshots: [
          file("a.png", png(300, 600)),
          file("b.png", png(1080, 2400)),
        ],
      },
      /320 to 3840/,
    ],
    [{ icon: [file("icon.png", Buffer.from("not an image"))] }, /not a PNG/],
  ])
    assert.throws(() => checkImages({ ...valid, ...change }), error);
});
