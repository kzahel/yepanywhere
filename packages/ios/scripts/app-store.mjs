// Publishes the iOS App Store listing from the repository through the App
// Store Connect API (docs/distribution/mobile/README.md#ios-app-store-release).
//
//   node packages/ios/scripts/app-store.mjs sync
//   node packages/ios/scripts/app-store.mjs release <version> <build> [--submit]
//
// sync updates the editable version's listing text, privacy URL, release
// mode and screenshots. release first moves the editable version to
// <version> (creating one after a released version), attaches the processed
// build, syncs, carries App Review contact/demo details forward and, with
// --submit, sends it for review. Approved versions release automatically.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const mobile = join(repo, "docs/distribution/mobile");
const env = process.env;
const required = (name) => {
  if (!env[name]) throw new Error(`Missing ${name}`);
  return env[name];
};
const appId = required("IOS_ASC_APP_ID");
const keyId = required("ASC_API_KEY_ID");
const issuer = required("ASC_API_ISSUER_ID");
const key = createPrivateKey(
  env.ASC_API_KEY_PATH
    ? await readFile(env.ASC_API_KEY_PATH)
    : Buffer.from(required("ASC_API_KEY_P8_BASE64"), "base64"),
);
const origin = "https://api.appstoreconnect.apple.com";
const locale = "en-US";
// Repository directory → App Store Connect display type, with its pixel size.
const displays = {
  "iphone-6.9": { type: "APP_IPHONE_67", size: [1320, 2868] },
  "ipad-13": { type: "APP_IPAD_PRO_3GEN_129", size: [2064, 2752] },
};
const editable = new Set([
  "PREPARE_FOR_SUBMISSION",
  "DEVELOPER_REJECTED",
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
]);

function token() {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload =
    encode({ alg: "ES256", kid: keyId, typ: "JWT" }) +
    "." +
    encode({
      iss: issuer,
      aud: "appstoreconnect-v1",
      iat: now,
      exp: now + 600,
    });
  return (
    payload +
    "." +
    sign("sha256", Buffer.from(payload), {
      key,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url")
  );
}
async function api(method, path, body) {
  const url = new URL(path.startsWith("/") ? path : "/v1/" + path, origin);
  if (url.origin !== origin) throw new Error("Unexpected Apple API origin");
  const response = await fetch(url, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + token(),
    },
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  if (!response.ok) {
    // Apple's error details name the rejected field; they carry no secrets.
    const detail = (() => {
      try {
        return JSON.parse(text)
          .errors.map((e) => `${e.code}: ${e.detail ?? e.title}`)
          .join("; ");
      } catch {
        return text.slice(0, 300);
      }
    })();
    throw new Error(
      `App Store Connect ${method} ${url.pathname} returned ${response.status}: ${detail}`,
    );
  }
  return text ? JSON.parse(text) : undefined;
}
const get = async (path) => (await api("GET", path)).data;
const patch = (type, id, attributes, relationships) =>
  api("PATCH", `${type}/${id}`, {
    data: {
      type,
      id,
      ...(attributes && { attributes }),
      ...(relationships && { relationships }),
    },
  });
const create = async (type, attributes, relationships) =>
  (await api("POST", type, { data: { type, attributes, relationships } })).data;
const one = (type, id) => ({ data: { type, id } });

async function listing() {
  const text = await readFile(join(mobile, "listing.en-US.txt"), "utf8");
  const field = (name) => {
    const match = new RegExp(`^${name}: (.+)$`, "m").exec(text);
    if (!match) throw new Error(`listing.en-US.txt lacks ${name}`);
    return match[1].trim();
  };
  const description =
    /^Full description:\n\n([\s\S]+?)\n\n[A-Z][^\n]*:\n/m.exec(text)?.[1];
  if (!description) throw new Error("listing.en-US.txt lacks Full description");
  const keywords = field("Apple keywords");
  const promotionalText = field("Apple promotional text");
  if (
    description.length > 4000 ||
    keywords.length > 100 ||
    promotionalText.length > 170
  )
    throw new Error("Listing text exceeds an App Store limit");
  return {
    description,
    keywords,
    promotionalText,
    marketingUrl: field("Marketing URL"),
    supportUrl: field("Support URL"),
    privacyPolicyUrl: field("Privacy policy URL"),
    copyright: field("Copyright"),
    reviewNotes: (
      await readFile(join(mobile, "app-review-notes.txt"), "utf8")
    ).trim(),
  };
}

async function editableVersion(versionString) {
  const versions = await get(
    `apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=200`,
  );
  const open = versions.find((v) => editable.has(v.attributes.appVersionState));
  if (versionString) {
    const existing = versions.find(
      (v) => v.attributes.versionString === versionString,
    );
    if (existing && existing !== open)
      throw new Error(
        `Version ${versionString} is already ${existing.attributes.appVersionState}`,
      );
    if (open && open.attributes.versionString !== versionString) {
      await patch("appStoreVersions", open.id, { versionString });
      open.attributes.versionString = versionString;
    }
    if (!open)
      return create(
        "appStoreVersions",
        { platform: "IOS", versionString },
        {
          app: one("apps", appId),
        },
      );
  }
  if (!open)
    throw new Error(
      "No editable App Store version; release a new version first",
    );
  return open;
}

async function syncScreenshots(localization) {
  const sets = await get(
    `appStoreVersionLocalizations/${localization.id}/appScreenshotSets?limit=50`,
  );
  for (const [directory, display] of Object.entries(displays)) {
    const folder = join(mobile, "ios-screenshots", directory);
    const files = (await readdir(folder))
      .filter((name) => name.endsWith(".png"))
      .sort();
    if (!files.length || files.length > 10)
      throw new Error(`${directory} needs 1 to 10 screenshots`);
    const local = [];
    for (const name of files) {
      const bytes = await readFile(join(folder, name));
      // PNG IHDR width/height, big-endian at bytes 16-23.
      const size = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
      if (size[0] !== display.size[0] || size[1] !== display.size[1])
        throw new Error(
          `${directory}/${name} is ${size.join("x")}, expected ${display.size.join("x")}`,
        );
      local.push({
        name,
        bytes,
        md5: createHash("md5").update(bytes).digest("hex"),
      });
    }
    let set = sets.find(
      (s) => s.attributes.screenshotDisplayType === display.type,
    );
    set ??= await create(
      "appScreenshotSets",
      { screenshotDisplayType: display.type },
      {
        appStoreVersionLocalization: one(
          "appStoreVersionLocalizations",
          localization.id,
        ),
      },
    );
    const remote = await get(
      `appScreenshotSets/${set.id}/appScreenshots?limit=10`,
    );
    if (
      remote.length === local.length &&
      remote.every(
        (shot, index) =>
          shot.attributes.sourceFileChecksum === local[index].md5 &&
          shot.attributes.assetDeliveryState?.state === "COMPLETE",
      )
    ) {
      console.log(`${directory}: ${local.length} screenshots unchanged`);
      continue;
    }
    for (const shot of remote) await api("DELETE", `appScreenshots/${shot.id}`);
    const uploaded = [];
    for (const file of local) {
      const shot = await create(
        "appScreenshots",
        { fileName: file.name, fileSize: file.bytes.length },
        {
          appScreenshotSet: one("appScreenshotSets", set.id),
        },
      );
      for (const operation of shot.attributes.uploadOperations) {
        const response = await fetch(operation.url, {
          method: operation.method,
          headers: Object.fromEntries(
            operation.requestHeaders.map((h) => [h.name, h.value]),
          ),
          body: file.bytes.subarray(
            operation.offset,
            operation.offset + operation.length,
          ),
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok)
          throw new Error(`Screenshot upload returned ${response.status}`);
      }
      await patch("appScreenshots", shot.id, {
        uploaded: true,
        sourceFileChecksum: file.md5,
      });
      uploaded.push(shot.id);
    }
    for (const id of uploaded) {
      for (let attempt = 0; ; attempt++) {
        const state = (await get(`appScreenshots/${id}`)).attributes
          .assetDeliveryState;
        if (state?.state === "COMPLETE") break;
        if (state?.state === "FAILED" || attempt > 60)
          throw new Error(
            `Screenshot processing ${state?.state}: ${JSON.stringify(state?.errors ?? [])}`,
          );
        await pause(5000);
      }
    }
    await api(
      "PATCH",
      `appScreenshotSets/${set.id}/relationships/appScreenshots`,
      {
        data: uploaded.map((id) => ({ type: "appScreenshots", id })),
      },
    );
    console.log(`${directory}: uploaded ${uploaded.length} screenshots`);
  }
}

async function sync(version, whatsNew) {
  const text = await listing();
  await patch("appStoreVersions", version.id, {
    releaseType: "AFTER_APPROVAL",
    copyright: text.copyright,
  });
  const [info] = (await get(`apps/${appId}/appInfos`)).filter(
    (i) => i.attributes.state !== "READY_FOR_DISTRIBUTION",
  );
  if (info) {
    const infoLocal = (
      await get(`appInfos/${info.id}/appInfoLocalizations`)
    ).find((l) => l.attributes.locale === locale);
    if (infoLocal.attributes.privacyPolicyUrl !== text.privacyPolicyUrl)
      await patch("appInfoLocalizations", infoLocal.id, {
        privacyPolicyUrl: text.privacyPolicyUrl,
      });
  }
  const localizations = await get(
    `appStoreVersions/${version.id}/appStoreVersionLocalizations`,
  );
  let localization = localizations.find((l) => l.attributes.locale === locale);
  const attributes = {
    description: text.description,
    keywords: text.keywords,
    promotionalText: text.promotionalText,
    marketingUrl: text.marketingUrl,
    supportUrl: text.supportUrl,
    // Apple rejects What's New on an app's first version.
    ...(whatsNew && { whatsNew }),
  };
  if (localization)
    await patch("appStoreVersionLocalizations", localization.id, attributes);
  else
    localization = await create(
      "appStoreVersionLocalizations",
      { locale, ...attributes },
      {
        appStoreVersion: one("appStoreVersions", version.id),
      },
    );
  await syncScreenshots(localization);
  return text;
}

// Contact and demo-login details belong to each version. Carry them from the
// most recent version that has them, so the credentials never enter CI.
const reviewDetail = (version) =>
  api("GET", `appStoreVersions/${version.id}/appStoreReviewDetail`).then(
    (response) => response?.data ?? null,
    (error) => {
      if (/ returned 404/.test(error.message)) return null;
      throw error;
    },
  );
async function reviewDetails(version, notes) {
  const current = await reviewDetail(version);
  let source = current;
  if (
    !current?.attributes.contactEmail ||
    !current.attributes.demoAccountName
  ) {
    const versions = await get(
      `apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=200`,
    );
    for (const other of versions.filter((v) => v.id !== version.id)) {
      const detail = await reviewDetail(other);
      if (
        detail?.attributes.contactEmail &&
        detail.attributes.demoAccountName
      ) {
        source = detail;
        break;
      }
    }
  }
  const fields = [
    "contactFirstName",
    "contactLastName",
    "contactPhone",
    "contactEmail",
    "demoAccountName",
    "demoAccountPassword",
    "demoAccountRequired",
  ];
  if (!source?.attributes.contactPhone || !source.attributes.demoAccountName)
    throw new Error(
      "Set the App Review contact and demo account once in App Store Connect",
    );
  const attributes = { notes };
  for (const field of fields) attributes[field] = source.attributes[field];
  if (current) await patch("appStoreReviewDetails", current.id, attributes);
  else
    await create("appStoreReviewDetails", attributes, {
      appStoreVersion: one("appStoreVersions", version.id),
    });
}

async function attachBuild(version, versionString, buildNumber) {
  const query = new URLSearchParams({
    "filter[app]": appId,
    "filter[version]": buildNumber,
    "filter[preReleaseVersion.version]": versionString,
  });
  const [build] = await get("builds?" + query);
  if (build?.attributes.processingState !== "VALID")
    throw new Error(`Build ${versionString} (${buildNumber}) is not processed`);
  await api(
    "PATCH",
    `appStoreVersions/${version.id}/relationships/build`,
    one("builds", build.id),
  );
  return build;
}

async function submit(version) {
  const open = await get(
    `reviewSubmissions?filter[app]=${appId}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW`,
  );
  const submission =
    open[0] ??
    (await create(
      "reviewSubmissions",
      { platform: "IOS" },
      { app: one("apps", appId) },
    ));
  const items = await get(`reviewSubmissions/${submission.id}/items`);
  if (!items.length)
    await create("reviewSubmissionItems", undefined, {
      reviewSubmission: one("reviewSubmissions", submission.id),
      appStoreVersion: one("appStoreVersions", version.id),
    });
  await patch("reviewSubmissions", submission.id, { submitted: true });
  return submission.id;
}

const app = await get(`apps/${appId}`);
if (app.attributes.bundleId !== "com.yepanywhere.ios")
  throw new Error("Wrong App Store Connect application");
const [command, versionString, buildNumber] = process.argv.slice(2);
if (command === "sync") {
  const version = await editableVersion();
  await sync(version);
  console.log(`Synced listing for ${version.attributes.versionString}`);
} else if (command === "release") {
  if (
    !/^\d+\.\d+\.\d+$/.test(versionString ?? "") ||
    !/^\d{1,4}\.\d{1,2}$/.test(buildNumber ?? "")
  )
    throw new Error("Usage: release <major.minor.patch> <build> [--submit]");
  const released = (
    await get(`apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=200`)
  ).some((v) => v.attributes.appVersionState === "READY_FOR_DISTRIBUTION");
  const notes = (
    await readFile(join(repo, "packages/ios/RELEASE_NOTES.txt"), "utf8")
  ).trim();
  const version = await editableVersion(versionString);
  const build = await attachBuild(version, versionString, buildNumber);
  const text = await sync(version, released ? notes : undefined);
  await reviewDetails(version, text.reviewNotes);
  const receipt = {
    appId,
    version: versionString,
    buildNumber,
    buildId: build.id,
    appStoreVersionId: version.id,
    releaseType: "AFTER_APPROVAL",
  };
  if (process.argv.includes("--submit"))
    receipt.reviewSubmissionId = await submit(version);
  console.log(JSON.stringify(receipt, null, 2));
  if (env.IOS_APP_STORE_RECEIPT)
    await writeFile(
      env.IOS_APP_STORE_RECEIPT,
      JSON.stringify(receipt, null, 2),
    );
} else throw new Error("Expected sync or release");
