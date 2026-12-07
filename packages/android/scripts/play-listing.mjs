// The en-US Google Play listing text and graphics, read from the repository and
// synced inside an open edit. Only fields and image types that differ from
// Play are written, so an unchanged listing is never re-uploaded.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const language = "en-US";
const limits = { title: 30, shortDescription: 80, fullDescription: 4000 };

// Google's preview asset requirements:
// https://support.google.com/googleplay/android-developer/answer/9866151
// Play accepted the committed 1080 x 2400 screenshots, so their documented
// 2:1 aspect guidance is not enforced here.
const MiB = 1024 * 1024;
const imageTypes = {
  icon: {
    files: ["packages/android/artwork/play-store-icon.png"],
    count: [1, 1],
    maxBytes: MiB,
    accepts: ({ width, height }) => width === 512 && height === 512,
    requirement: "512 x 512",
  },
  featureGraphic: {
    files: ["docs/distribution/mobile/feature-graphic.png"],
    count: [1, 1],
    maxBytes: 15 * MiB,
    accepts: ({ width, height, alpha }) =>
      width === 1024 && height === 500 && !alpha,
    requirement: "1024 x 500 without alpha",
  },
  phoneScreenshots: {
    directory: "docs/distribution/mobile/android-screenshots",
    count: [2, 8],
    maxBytes: 8 * MiB,
    accepts: ({ width, height }) =>
      Math.min(width, height) >= 320 && Math.max(width, height) <= 3840,
    requirement: "320 to 3840 pixels per side",
  },
};

export function parseListing(text) {
  const field = (name) => {
    const match = new RegExp(`^${name}: (.+)$`, "m").exec(text);
    if (!match) throw new Error(`listing.en-US.txt lacks ${name}`);
    return match[1].trim();
  };
  const heading = "\nFull description:\n\n";
  const start = text.indexOf(heading);
  if (start < 0) throw new Error("listing.en-US.txt lacks Full description");
  // The description ends at the next "Heading:" paragraph or the file end.
  const rest = text.slice(start + heading.length);
  const end = /\n\n[A-Z][^\n]*:\n/.exec(rest)?.index ?? rest.length;
  const listing = {
    title: field("Name"),
    shortDescription: field("Google Play short description"),
    fullDescription: rest.slice(0, end).trim(),
  };
  for (const [key, max] of Object.entries(limits)) {
    const length = [...listing[key]].length;
    if (!length || length > max)
      throw new Error(`Google Play ${key} must be 1 to ${max} characters`);
  }
  return listing;
}

export function pngInfo(bytes) {
  if (
    bytes.length < 33 ||
    bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
    bytes.toString("latin1", 12, 16) !== "IHDR"
  )
    throw new Error("Not a PNG image");
  const colorType = bytes[25];
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    // Grayscale+alpha and RGBA; palette transparency is not used here.
    alpha: colorType === 4 || colorType === 6,
  };
}

export function checkImages(images) {
  for (const [type, rule] of Object.entries(imageTypes)) {
    const files = images[type] ?? [];
    const [min, max] = rule.count;
    if (files.length < min || files.length > max)
      throw new Error(`Google Play ${type} needs ${min} to ${max} PNG files`);
    for (const { name, bytes } of files) {
      let info;
      try {
        info = pngInfo(bytes);
      } catch {
        throw new Error(`${name} is not a PNG image`);
      }
      if (!rule.accepts(info) || bytes.length > rule.maxBytes)
        throw new Error(
          `${name} is ${info.width} x ${info.height}${info.alpha ? " with alpha" : ""}, ` +
            `${bytes.length} bytes; ${type} needs ${rule.requirement}, at most ${rule.maxBytes} bytes`,
        );
    }
  }
  return images;
}

export async function loadListing(root = repo) {
  const listing = parseListing(
    await readFile(
      join(root, "docs/distribution/mobile/listing.en-US.txt"),
      "utf8",
    ),
  );
  const images = {};
  for (const [type, rule] of Object.entries(imageTypes)) {
    const paths = rule.files
      ? rule.files
      : (await readdir(join(root, rule.directory)))
          .filter((name) => name.endsWith(".png"))
          .sort()
          .map((name) => join(rule.directory, name));
    images[type] = await Promise.all(
      paths.map(async (name) => {
        const bytes = await readFile(join(root, name));
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        return { name, bytes, sha256 };
      }),
    );
  }
  return { listing, images: checkImages(images) };
}

// call is a createPlayRequest() caller; editPath is "/<edit id>".
export async function syncListing(call, editPath, { listing, images }) {
  const listingPath = `${editPath}/listings/${language}`;
  const current = await call("GET", listingPath, undefined, {
    allowMissing: true,
  });
  const changed = Object.keys(limits).filter(
    (key) => (current?.[key] ?? "") !== listing[key],
  );
  // PATCH keeps fields this sync does not own, such as the promo video.
  if (changed.length)
    await call(current ? "PATCH" : "PUT", listingPath, {
      language,
      ...listing,
    });

  const receipt = { language, text: changed.length ? changed : "unchanged" };
  for (const [type, files] of Object.entries(images)) {
    const imagePath = `${listingPath}/${type}`;
    const { images: remote = [] } =
      (await call("GET", imagePath, undefined, { allowMissing: true })) ?? {};
    const local = files.map((file) => file.sha256);
    if (
      remote.length === local.length &&
      remote.every((image, index) => image.sha256 === local[index])
    ) {
      receipt[type] = { status: "unchanged", sha256: local };
      continue;
    }
    // Replace the whole type so Play keeps the repository's order.
    if (remote.length) await call("DELETE", imagePath);
    for (const file of files) {
      const uploaded = await call(
        "POST",
        `${imagePath}?uploadType=media`,
        file.bytes,
        { upload: true, contentType: "image/png" },
      );
      if (uploaded?.image?.sha256 !== file.sha256)
        throw new Error(`Play stored different bytes for ${file.name}`);
    }
    receipt[type] = {
      status: "replaced",
      sha256: local,
      previous: remote.map((image) => image.sha256),
    };
  }
  return receipt;
}
