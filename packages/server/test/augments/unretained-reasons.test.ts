import { afterEach, expect, it, vi } from "vitest";
import {
  __test__,
  type MarkdownUnretainedReason,
  observeMarkdownAugmentCache,
  renderMarkdownToHtml,
} from "../../src/augments/markdown-augments.js";
import type { SafeMarkdownRenderOptions } from "../../src/augments/safe-markdown.js";
import { augmentPersistedSessionMessages } from "../../src/sessions/persisted-augments.js";
import type { Message } from "../../src/supervisor/types.js";

afterEach(() => __test__.resetMarkdownHtmlCache());

type Links = NonNullable<SafeMarkdownRenderOptions["projectFileLinks"]>;
const links = (index?: Partial<Links["index"]>) =>
  ({
    projectId: "project",
    projectPath: "/project",
    ...(index ? { index } : {}),
  }) as unknown as Links;

async function reasonFor(options: SafeMarkdownRenderOptions) {
  const seen: Array<MarkdownUnretainedReason | undefined> = [];
  await observeMarkdownAugmentCache(
    (_result, retained, reason) => {
      expect(retained).toBe(reason === undefined);
      seen.push(reason);
    },
    () => renderMarkdownToHtml("See src/probe.ts", options),
  );
  return seen;
}

it("gives the cause of every render it could not keep", async () => {
  expect(await reasonFor({})).toEqual([undefined]);
  expect(await reasonFor({ inlineLocalImages: true })).toEqual([
    "inline_local_images",
  ]);
  expect(await reasonFor({ projectFileLinks: links() })).toEqual([
    "no_path_index",
  ]);
  const unavailable = vi.fn(async () => {
    throw new Error("index is closed");
  });
  expect(
    await reasonFor({
      projectFileLinks: links({
        sourceRevision: () => 1,
        resolvePaths: unavailable,
      } as never),
    }),
  ).toEqual(["path_index_unavailable"]);
});

it("totals unretained causes for one detail read", async () => {
  const message = (text: string) =>
    ({ type: "assistant", message: { content: text } }) as unknown as Message;
  expect(
    await augmentPersistedSessionMessages([message("one"), message("two")], {
      inlineLocalImages: true,
    }),
  ).toMatchObject({
    cacheMisses: 2,
    unretainedCount: 2,
    unretainedReasons: { inline_local_images: 2 },
  });
});
