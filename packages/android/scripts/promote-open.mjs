import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createPlayRequest } from "./play-request.mjs";

export async function promoteOpen({
  token,
  versionCode,
  sourceCommit,
  sha256,
  request,
}) {
  const call = createPlayRequest(token, request);
  if (
    !Number.isSafeInteger(versionCode) ||
    versionCode <= 1002 ||
    versionCode > 2100000000 ||
    !/^[a-f0-9]{40}$/.test(sourceCommit) ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    throw new Error("Expected the code, source and hash of a signed CI build");

  const edit = await call("POST", "", {});
  const editPath = `/${encodeURIComponent(edit.id)}`;
  let committed = false;
  try {
    const { tracks } = await call("GET", `${editPath}/tracks`);
    const internal = tracks.filter(({ track }) =>
      ["internal", "qa"].includes(track),
    );
    const open = tracks.find(({ track }) => track === "beta");
    if (internal.length !== 1 || !open?.releases?.length)
      throw new Error("Expected existing internal and Open testing releases");

    const code = String(versionCode);
    const matches = (release) =>
      release.status === "completed" &&
      release.name === `ci ${sourceCommit}` &&
      release.versionCodes?.length === 1 &&
      release.versionCodes[0] === code;
    const candidate = internal[0].releases?.find(matches);
    if (!candidate)
      throw new Error("The requested build is absent from internal testing");
    const { bundles } = await call("GET", `${editPath}/bundles`);
    if (
      !bundles?.some(
        (bundle) =>
          bundle.versionCode === versionCode && bundle.sha256 === sha256,
      )
    )
      throw new Error(
        "Play bundle identity differs from the signed CI receipt",
      );

    const receipt = { track: open.track, versionCode, sourceCommit, sha256 };
    if (open.releases.length === 1 && matches(open.releases[0]))
      return { status: "already_committed", ...receipt };
    if (
      open.releases.some(
        (release) =>
          release.status !== "completed" ||
          release.versionCodes?.some(
            (published) => Number(published) >= versionCode,
          ),
      )
    )
      throw new Error(
        "Open testing has a newer build or a rollout in progress",
      );

    await call("PUT", `${editPath}/tracks/beta`, {
      track: open.track,
      releases: [
        {
          name: candidate.name,
          status: candidate.status,
          versionCodes: candidate.versionCodes,
          releaseNotes: candidate.releaseNotes,
        },
      ],
    });
    await call("POST", `${editPath}:validate`);
    await call("POST", `${editPath}:commit?changesNotSentForReview=false`);
    committed = true;
    return { status: "submitted", ...receipt };
  } finally {
    if (!committed) await call("DELETE", editPath);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const receipt = await promoteOpen({
    token: process.env.PLAY_ACCESS_TOKEN,
    versionCode: Number(process.env.PLAY_VERSION_CODE),
    sourceCommit: process.env.PLAY_SOURCE_SHA,
    sha256: process.env.PLAY_BUNDLE_SHA256,
  });
  await writeFile(
    "open-testing-receipt.json",
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  console.log(JSON.stringify(receipt));
}
