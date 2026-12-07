// Releases the bundled YA app to everyone on Google Play's production track,
// with the repository's listing, graphics and release notes, in one edit
// that is sent for review (docs/distribution/mobile/README.md#android-production-release).
//
//   node publish-production.mjs signed.aab receipt.json
//
// Environment: PLAY_ACCESS_TOKEN, PLAY_VERSION_CODE, PLAY_VERSION_NAME and
// GITHUB_SHA. Countries, testers and other tracks are never modified.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadListing, syncListing } from "./play-listing.mjs";
import { createPlayRequest } from "./play-request.mjs";

const track = "production";

export async function publishProduction({
  token,
  bundle,
  versionCode,
  versionName,
  sourceCommit,
  releaseNotes,
  store,
  request = fetch,
}) {
  if (
    !Number.isSafeInteger(versionCode) ||
    versionCode <= 1002 ||
    versionCode > 2100000000
  )
    throw new Error("Invalid release version code");
  if (!/^\d+\.\d+\.\d+$/.test(versionName ?? ""))
    throw new Error("Release version name must be X.Y.Z");
  if (!/^[a-f0-9]{40}$/.test(sourceCommit ?? ""))
    throw new Error("Invalid source commit");
  if (!releaseNotes || [...releaseNotes].length > 500)
    throw new Error("Release notes must be 1 to 500 characters");
  const call = createPlayRequest(token, request);
  const sha256 = createHash("sha256").update(bundle).digest("hex");
  const code = String(versionCode);
  const receipt = { track, versionName, versionCode, sourceCommit, sha256 };

  const edit = await call("POST", "", {});
  const editPath = `/${encodeURIComponent(edit.id)}`;
  let committed = false;
  try {
    const { tracks = [] } = await call("GET", `${editPath}/tracks`);
    const production = tracks.find((entry) => entry.track === track);
    if (!production) throw new Error("Play reports no production track");
    const releases = production.releases ?? [];
    const bundleMatches = (entry) =>
      entry.versionCode === versionCode && entry.sha256 === sha256;

    // A retried publish job finds its own committed release.
    if (releases.some((release) => release.versionCodes?.includes(code))) {
      const { bundles = [] } = await call("GET", `${editPath}/bundles`);
      if (!bundles.some(bundleMatches))
        throw new Error("Production holds this version code with other bytes");
      return { status: "already_committed", ...receipt };
    }
    if (releases.some((release) => release.name === versionName))
      throw new Error(
        `Production already has ${versionName}; tag a new version`,
      );
    // Every track counts: a lower code would leave testers on a newer build,
    // and a stale tag run must not replace a newer production release.
    const newest = Math.max(
      0,
      ...tracks.flatMap((entry) =>
        (entry.releases ?? []).flatMap((release) =>
          (release.versionCodes ?? []).map(Number),
        ),
      ),
    );
    if (versionCode <= newest)
      throw new Error(`Play already has newer version code ${newest}`);

    receipt.listing = await syncListing(call, editPath, store);

    // Reuse an uploaded bundle only if its exact signed bytes match.
    const { bundles = [] } = await call("GET", `${editPath}/bundles`);
    const uploaded =
      bundles.find((entry) => entry.versionCode === versionCode) ??
      (await call("POST", `${editPath}/bundles?uploadType=media`, bundle, {
        upload: true,
      }));
    if (!bundleMatches(uploaded))
      throw new Error(
        "Play bundle version or SHA-256 differs from the signed candidate",
      );

    // A completed release without userFraction is a 100% rollout.
    await call("PUT", `${editPath}/tracks/${track}`, {
      track,
      releases: [
        {
          name: versionName,
          versionCodes: [code],
          status: "completed",
          releaseNotes: [{ language: "en-US", text: releaseNotes }],
        },
      ],
    });
    await call("POST", `${editPath}:validate`, {});
    await call("POST", `${editPath}:commit?changesNotSentForReview=false`, {});
    committed = true;
    return { status: "submitted", ...receipt };
  } finally {
    // Deleting is cleanup; it must not hide the error that caused it.
    if (!committed) await call("DELETE", editPath).catch(() => {});
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [bundlePath, receiptPath] = process.argv.slice(2);
  if (!bundlePath || !receiptPath)
    throw new Error("Usage: publish-production.mjs signed.aab receipt.json");
  const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const receipt = await publishProduction({
    token: process.env.PLAY_ACCESS_TOKEN,
    bundle: await readFile(bundlePath),
    versionCode: Number(process.env.PLAY_VERSION_CODE),
    versionName: process.env.PLAY_VERSION_NAME,
    sourceCommit: process.env.GITHUB_SHA,
    releaseNotes: (
      await readFile(join(repo, "packages/android/RELEASE_NOTES.txt"), "utf8")
    ).trim(),
    store: await loadListing(repo),
  });
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt, null, 2));
}
