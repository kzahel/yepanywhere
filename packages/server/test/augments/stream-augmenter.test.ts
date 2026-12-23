import { describe, expect, it } from "vitest";
import { renderSafeMarkdown } from "../../src/augments/safe-markdown.js";
import {
  createStreamAugmenter,
  type MarkdownAugmentData,
  type PendingData,
} from "../../src/augments/stream-augmenter.js";

describe("assistant snapshot markdown", () => {
  it("renders cumulative snapshots once, including completion and the next message", async () => {
    const blocks: MarkdownAugmentData[] = [];
    const pending: PendingData[] = [];
    const augmenter = await createStreamAugmenter({
      onMarkdownAugment: (event) => blocks.push(event),
      onPending: (event) => pending.push(event),
    });
    const message = (uuid: string, text: string, streaming = true) => ({
      type: "assistant",
      uuid,
      _isStreaming: streaming,
      message: { role: "assistant", content: text },
    });
    for (const text of ["I’ll", "I’ll open", "I’ll open a Clair sketch."]) {
      await augmenter.processStreamingMessage(message("first", text));
    }
    expect(pending.at(-1)?.html).toBe("I’ll open a Clair sketch.");
    await augmenter.processStreamingMessage(
      message("first", "I’ll open a Clair sketch.", false),
    );
    expect(blocks).toEqual([
      expect.objectContaining({
        messageId: "first",
        blockIndex: 0,
        html: "<p>I’ll open a Clair sketch.</p>",
      }),
    ]);
    await augmenter.processStreamingMessage(
      message("second", "Next paragraph."),
    );
    expect(pending.at(-1)).toEqual({
      messageId: "second",
      html: "Next paragraph.",
    });
  });

  it("links relative files in blocks that finish mid-stream", async () => {
    const blocks: MarkdownAugmentData[] = [];
    const augmenter = await createStreamAugmenter({
      onMarkdownAugment: (event) => blocks.push(event),
      onPending: () => {},
      safeMarkdownOptions: {
        projectFileLinks: {
          projectId: "project-1",
          projectPath: "/work/project",
          fileExists: () => true,
        },
      },
    });
    await augmenter.processStreamingMessage({
      type: "assistant",
      uuid: "first",
      _isStreaming: true,
      message: { role: "assistant", content: "See [a](docs/a.md).\n\nNext" },
    });
    expect(blocks[0]?.html).toContain("path=docs%2Fa.md");
  });

  it("converges on complete directive HTML after split chunks", async () => {
    const blocks: MarkdownAugmentData[] = [];
    const pending: PendingData[] = [];
    const augmenter = await createStreamAugmenter({
      onMarkdownAugment: (event) => blocks.push(event),
      onPending: (event) => pending.push(event),
    });
    const first = 'See :codex-file-citation{path="/tmp/report.pdf"';
    const firstBlock = first + " page_number=4}";
    const second = ':codex-followup[Review **the chart**]{prompt="Continue"}';
    const complete = firstBlock + "\n\n" + second;
    const message = (text: string, streaming = true) => ({
      type: "assistant",
      uuid: "codex-directives",
      _isStreaming: streaming,
      message: { role: "assistant", content: text },
    });

    await augmenter.processStreamingMessage(message(first));
    expect(pending.at(-1)?.html).toContain(":codex-file-citation");
    expect(pending.at(-1)?.html).not.toMatch(/ya-directive|\/api\/local-file/);
    expect(blocks).toEqual([]);

    await augmenter.processStreamingMessage(message(complete.slice(0, -4)));
    expect(blocks).toEqual([
      expect.objectContaining({
        blockIndex: 0,
        html: renderSafeMarkdown(firstBlock),
      }),
    ]);
    expect(pending.at(-1)?.html).not.toContain("ya-directive");

    await augmenter.processStreamingMessage(message(complete, false));
    expect(blocks.map((block) => block.html).join("\n")).toBe(
      renderSafeMarkdown(complete),
    );
    expect(blocks[0]?.html).toContain("report.pdf · p.\u00a04");
    expect(blocks[1]?.html).toContain("ya-directive-followup");
  });

  it("continues a late subscriber's snapshot without appending its prefix again", async () => {
    const pending: PendingData[] = [];
    const augmenter = await createStreamAugmenter({
      onMarkdownAugment: () => {},
      onPending: (event) => pending.push(event),
    });
    await augmenter.processCatchUp("I’ll open", "first");
    await augmenter.processStreamingMessage({
      type: "assistant",
      uuid: "first",
      _isStreaming: true,
      message: { content: "I’ll open a Clair sketch." },
    });
    expect(pending.at(-1)).toEqual({
      messageId: "first",
      html: "I’ll open a Clair sketch.",
    });
    augmenter.reset();
    await augmenter.processStreamingMessage({
      type: "assistant",
      uuid: "first",
      _isStreaming: true,
      message: { content: "Fresh" },
    });
    expect(pending.at(-1)?.html).toBe("Fresh");
  });
});
