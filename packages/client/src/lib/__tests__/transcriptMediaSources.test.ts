import { expect, it, vi } from "vitest";
import { createAttachmentMediaSource } from "../transcriptMediaSources";
import { FakeSourceTransport } from "../transport";

it("decodes a public share's inline image without a remote file", async () => {
  const readCached = vi.fn(async () => null);
  const source = createAttachmentMediaSource({
    previewUrl: "data:image/png;base64,YQ==",
    remotePath: null,
    readCached,
    share: {
      projectId: "L3Byb2plY3Q",
      relayUrl: "wss://relay.example/ws",
      relayUsername: "owner",
      secret: "share-secret",
      viewerId: "viewer",
    },
    transport: new FakeSourceTransport(),
    unavailable: "Missing image",
  });
  const blob = await source.fetchBlob?.(
    "image.png",
    "attachment-preview",
    "modal",
  );
  expect(blob).toMatchObject({ type: "image/png", size: 1 });
  expect(readCached).not.toHaveBeenCalled();
});
