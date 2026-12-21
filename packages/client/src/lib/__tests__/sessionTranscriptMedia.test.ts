import { describe, expect, it } from "vitest";
import type {
  RenderItem,
  TextItem,
  ToolCallItem,
} from "@yep-anywhere/shared/transcript/items";
import { collectSessionTranscriptMedia } from "../sessionTranscriptMedia";

function read(id: string, path: string): ToolCallItem {
  return {
    type: "tool_call",
    id,
    toolName: "Read",
    status: "complete",
    sourceMessages: [],
    toolInput: { file_path: path },
    toolResult: {
      isError: false,
      content: "",
      structured: {
        type: "image",
        file: { type: "image/png", base64: "aQ==" },
      },
    },
  };
}

function html(id: string, augmentHtml: string): TextItem {
  return {
    type: "text",
    id,
    text: "",
    sourceMessages: [],
    sourceBlockIndex: 0,
    augmentHtml,
  };
}

describe("collectSessionTranscriptMedia", () => {
  it("keeps chronological occurrences and prefers captured tool results", () => {
    const firstRead = read("standalone", "/repo/tool.png");
    const exploredRead = read("explored", "/repo/tool.png");
    const image = {
      state: "stored" as const,
      toolCallId: "standalone",
      id: "stored-a",
      filename: "tool.png",
      byteLength: 128,
      mimeType: "image/png",
    };
    const items: RenderItem[] = [
      {
        type: "user_prompt",
        id: "user",
        sourceMessages: [],
        content:
          "See [this](</repo/user image.png>) and `[code](/repo/excluded.png)`.\n\nUser uploaded files:\n- [upload.png](/repo/upload.png) (3 KB, image/png)",
      },
      {
        ...firstRead,
        toolResult: {
          isError: false,
          content: "",
          structured: firstRead.toolResult?.structured,
          media: [image],
        },
      },
      exploredRead,
      read("explored-repeat", "/repo/tool.png"),
      {
        ...read("video", "/repo/demo.mp4"),
        toolName: "Exec",
        toolResult: {
          isError: false,
          content: "",
          media: [
            {
              ...image,
              id: "clip",
              toolCallId: "video",
              filename: "demo.mp4",
              mimeType: "video/mp4",
            },
            { state: "rejected", toolCallId: "video", reason: "too-large" },
          ],
        },
      },
      {
        ...read("view", "/repo/legacy.png"),
        toolName: "ViewImage",
        toolInput: { path: "/repo/legacy.png" },
        toolResult: { content: "", isError: false },
      },
      html(
        "answer",
        '<a href="/api/local-image?path=%2Frepo%2Ffallback.png" class="local-media-link" data-media-type="image">Fallback<span class="local-media-type">(image)</span></a><img data-ya-resource="local-media" data-ya-media-type="image" data-ya-path="/repo/a&amp;b.png" alt="Embedded">',
      ),
    ];
    const media = collectSessionTranscriptMedia(items);
    expect(
      media.map(({ id, path, mediaType }) => [id, path, mediaType]),
    ).toEqual([
      ["user:inline-image:0", "/repo/user image.png", "image"],
      ["user:attachment:/repo/upload.png", "upload.png", "image"],
      ["stored:stored-a", "tool.png", "image"],
      ["explored:tool-image", "/repo/tool.png", "image"],
      ["explored-repeat:tool-image", "/repo/tool.png", "image"],
      ["stored:clip", "demo.mp4", "video"],
      ["view:tool-image", "/repo/legacy.png", "image"],
      ["answer:inline-image:0", "/repo/fallback.png", "image"],
      ["answer:embedded-image:0", "/repo/a&b.png", "image"],
    ]);
    expect(media[2]).toMatchObject({
      filePath: "/repo/tool.png",
      sourceItemId: "standalone",
    });
    expect(collectSessionTranscriptMedia([exploredRead, ...items])[0]).toBe(
      media[3],
    );
  });

  it("preserves provider inline attachments and ignores rejected reads", () => {
    const pathless = read("rejected", "/repo/image.png");
    expect(
      collectSessionTranscriptMedia([
        {
          id: "codex",
          type: "user_prompt",
          sourceMessages: [],
          content: [
            { type: "input_image", image_url: "data:image/png;base64,aQ==" },
          ],
        },
        {
          ...pathless,
          toolResult: {
            content: "",
            isError: false,
            structured: pathless.toolResult?.structured,
            media: [
              {
                state: "rejected",
                toolCallId: "rejected",
                reason: "storage-unavailable",
              },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        id: "codex:attachment:codex-inline://image/1",
        path: "pasted-image-1.png",
        filePath: "codex-inline://image/1",
        previewUrl: "data:image/png;base64,aQ==",
        mediaType: "image",
        source: "attachment",
        sourceItemId: "codex",
      },
    ]);
  });
});
