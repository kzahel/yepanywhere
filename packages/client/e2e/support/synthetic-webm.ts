/**
 * A playable WebM of any size, for tests that need a browser to range-read and
 * seek a real video without a large binary in the repository.
 *
 * One VP8 keyframe (640x360 color bars) repeats throughout. Every second is its
 * own cluster, padded with a Void element, and the cues come first, so a seek
 * reads the target cluster and nothing between.
 */
const KEYFRAME = Buffer.from(
  "MEUAnQEqgAJoAQTHCIWFiIWEiCwCIkxyh/LxaIvh/efyz5fD6HVcCMD/6APP/7oCFQiMUPX+" +
    "MUPYxRJgL9PYwyyI/xih7GKJV8g5tAelOfqJb3/WN72421H7+UOHDiXF1lQtR7cWrpTn6oeQ" +
    "33ZoWdOnZW2o/fyh0Ob1B7UfxC97cBDhw4dDyG+7NC0J6yP38olxdZULUexZ1CgXvbgIcS3v" +
    "+sb3txtqP38ocOHEuLrKhaj24tXSnP1Q8hvuzQs6dOyttR+/lDoc3qD2o/iF724CHDhw6HkN" +
    "92aFoT1kfv5RLi6yoWo9izqFAve3AQ4lvf9Y3vbjbUfv5Q4cOJcXWVC1HtxaulOfqh5Dfdmh" +
    "Z06dlbaj9/KHQ5vUHtR/EL3twEOHDh0PIb7s0LQnrI/fyiXF1lQtR7FnUKBe9uAhxLe/6xve" +
    "3G2o/fyhw4cS4usqFqPbi1dKc/VDyG+7NCx1LSsdkfcf8thB4TmEI84ZeteW+n9P6YJYSD7y" +
    "ckMUVY6JAzmEI84YR6sc339gm/7I0MiplqHYqwLQbGzIVUEj55S902mOKNlX0/qP/hvMi793" +
    "+SZSkerHRKYnkQacyJ5lF5zIo7Ua5X9Ojmzu2NSRMmyePYtCXKHEs0ZTYmCVsalR+ZUOQa6P" +
    "YuUEOHQtUW7K21Htjzaj/9zfINdKc/UOhaot2VtqPbHm1H/7m+Qa6U5+odC1RbsrbUe2PNqP" +
    "/3N8g10pz9Q6Fqi3ZW2o9sebUf/uaIDilAYcp8XYfnBdZYUmAPPqLGPoN+Si1C2FFDqbifnl" +
    "ckTJWkOG1Jhv+yO8iKG0OHRqW2Uu5jGcdkYsl6doQhwymfLGXEDFkJu/hM9sctAwNiDaWvO5" +
    "9nvfpGDSOwAAQhYgk3g1BrbjUWQIPqGBsm3eJ7Sb/H/7McBg6gmDCGquLM1d9/4KIdzM6UZA" +
    "AhhoaRdCqpFIAAP7m5rwxn4JUoIDijOPrOYAkDMQepgAANEjP3wg1QBssAJnPlWtbXsWwCAL" +
    "XKhTl1iTV5gFQUBhgbuAAA==",
  "base64",
);

export const SYNTHETIC_WEBM_SIZE = { width: 640, height: 360 };

/** Players decode a fixed number of frames ahead, so few would mean far ahead. */
const FRAMES_PER_SECOND = 10;

function element(id: number, ...content: (Buffer | string)[]): Buffer {
  const body = Buffer.concat(content.map((part) => Buffer.from(part)));
  const idHex = id.toString(16);
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE((0x01n << 56n) | BigInt(body.length));
  return Buffer.concat([Buffer.from(idHex, "hex"), size, body]);
}

/** Fixed width, so that cue positions do not change the cues' own length. */
function uint(id: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return element(id, bytes);
}

function float(id: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return element(id, bytes);
}

export function syntheticWebm({
  seconds,
  bytesPerSecond,
}: {
  seconds: number;
  bytesPerSecond: number;
}): Buffer {
  const frames = Array.from({ length: FRAMES_PER_SECOND }, (_, frame) => {
    // Track 1, milliseconds after the cluster's time, keyframe.
    const header = Buffer.from([0x81, 0, 0, 0x80]);
    header.writeInt16BE((frame * 1000) / FRAMES_PER_SECOND, 1);
    return element(0xa3, header, KEYFRAME);
  });
  const padding = Math.max(
    0,
    bytesPerSecond - FRAMES_PER_SECOND * KEYFRAME.length,
  );
  const clusters = Array.from({ length: seconds }, (_, second) =>
    element(
      0x1f43b675,
      uint(0xe7, second * 1000),
      ...frames,
      element(0xec, Buffer.alloc(padding)),
    ),
  );
  const info = element(
    0x1549a966,
    uint(0x2ad7b1, 1_000_000),
    float(0x4489, seconds * 1000),
    element(0x4d80, "ya-e2e"),
    element(0x5741, "ya-e2e"),
  );
  const tracks = element(
    0x1654ae6b,
    element(
      0xae,
      uint(0xd7, 1),
      uint(0x73c5, 1),
      uint(0x83, 1),
      uint(0x23e383, 1_000_000_000 / FRAMES_PER_SECOND),
      element(0x86, "V_VP8"),
      element(
        0xe0,
        uint(0xb0, SYNTHETIC_WEBM_SIZE.width),
        uint(0xba, SYNTHETIC_WEBM_SIZE.height),
      ),
    ),
  );
  const cues = (firstCluster: number) => {
    let position = firstCluster;
    return element(
      0x1c53bb6b,
      ...clusters.map((cluster, second) => {
        const cue = element(
          0xbb,
          uint(0xb3, second * 1000),
          element(0xb7, uint(0xf7, 1), uint(0xf1, position)),
        );
        position += cluster.length;
        return cue;
      }),
    );
  };
  const firstCluster = info.length + tracks.length + cues(0).length;
  return Buffer.concat([
    element(
      0x1a45dfa3,
      uint(0x4286, 1),
      uint(0x42f7, 1),
      uint(0x42f2, 4),
      uint(0x42f3, 8),
      element(0x4282, "webm"),
      uint(0x4287, 2),
      uint(0x4285, 2),
    ),
    element(0x18538067, info, tracks, cues(firstCluster), ...clusters),
  ]);
}
