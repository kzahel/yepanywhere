import { describe, expect, it } from "vitest";
import { extractNativeMedia } from "../../src/media/media-index-extraction.js";

describe("Pi native media timestamps", () => {
  it.each([1797933600123, 1797933600])(
    "indexes a prompt image with numeric timestamp %d",
    (timestamp) => {
      const record = {
        type: "message",
        id: "prompt",
        message: {
          role: "user",
          timestamp,
          content: [
            {
              type: "image",
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8ioAAAAASUVORK5CYII=",
            },
          ],
        },
      };
      expect(
        extractNativeMedia(
          record,
          { sessionId: "session", projectId: "project", provider: "pi" },
          { path: "session.jsonl", offset: 0, byteLength: 250 },
          0,
          new Map(),
        ),
      ).toMatchObject([
        {
          timestampMs: timestamp === 1797933600 ? 1797933600000 : 1797933600123,
        },
      ]);
    },
  );
});
