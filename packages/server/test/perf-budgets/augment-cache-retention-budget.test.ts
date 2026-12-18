import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { expect, it, vi } from "vitest";
import { getFinalMarkdownHtml } from "../../src/augments/finalized-message-augmenter.js";
import {
  __test__,
  markdownAugmentCacheDiagnostics,
} from "../../src/augments/markdown-augments.js";
import { highlightWorker } from "../../src/highlighting/highlight-worker-host.js";
import {
  getProjectPathIndex,
  invalidateProjectPathIndex,
} from "../../src/projects/projectPathIndex.js";
import {
  detachSessionMessageProjection,
  normalizeSession,
} from "../../src/sessions/normalization.js";
import { augmentPersistedSessionMessages } from "../../src/sessions/persisted-augments.js";
import type { Message } from "../../src/supervisor/types.js";
import { codexSessionFixture } from "../sessions/provider-session-fixtures.js";

it("reuses Claude and Codex catch-up Markdown while refreshing external file links", async () => {
  const root = await mkdtemp(join(tmpdir(), "ya-augment-budget-"));
  const absolutePath = join(root, "absolute.ts").replaceAll("\\", "/");
  const homePath = join(root, "home.ts");
  const projectPath = join(root, "project");
  const relativePath = "src/probe.ts";
  const highlight = vi.spyOn(highlightWorker, "highlight");
  try {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    await mkdir(join(projectPath, "src"), { recursive: true });
    const externalPaths = [absolutePath, homePath];
    const writeExternalFiles = () =>
      Promise.all(externalPaths.map((path) => writeFile(path, "fixture")));
    await writeExternalFiles();
    await writeFile(join(projectPath, relativePath), "fixture");

    const allowed = new Set(externalPaths.map((path) => normalize(path)));
    const resolveAbsoluteFilePaths = async (paths: readonly string[]) => {
      const existing = new Set<string>();
      await Promise.all(
        paths.map(async (path) => {
          if (!allowed.has(normalize(path))) return;
          const info = await stat(path).catch(() => undefined);
          if (info?.isFile()) existing.add(path);
        }),
      );
      return existing;
    };
    const markdown = (provider: string) =>
      [
        `Checked \`${absolutePath}\` and ~/home.ts alongside \`${relativePath}\`.`,
        "",
        "```typescript",
        `const provider = "${provider}";`,
        "```",
      ].join("\n");
    const timestamp = "2026-12-18T00:00:00Z";
    const codex = normalizeSession(
      codexSessionFixture(
        [
          {
            type: "response_item",
            timestamp,
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: markdown("codex") }],
            },
          },
        ],
        {
          id: "codex-session",
          title: "Codex cache fixture",
          provider: "codex",
          from: timestamp,
          to: timestamp,
        },
      ),
    );
    expect(codex.messages).toHaveLength(1);
    const messages: Message[] = [
      {
        uuid: "claude-reply",
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: markdown("claude") }],
        },
      },
      ...codex.messages,
    ];

    async function catchUp() {
      const projection = detachSessionMessageProjection(messages);
      const index = await getProjectPathIndex(projectPath);
      const workStarts = markdownAugmentCacheDiagnostics().workStarts;
      highlight.mockClear();
      try {
        const diagnostics = await augmentPersistedSessionMessages(projection, {
          projectFileLinks: {
            projectId: "test-project",
            projectPath,
            index,
            resolveAbsoluteFilePaths,
          },
        });
        return {
          diagnostics,
          html: projection.map(getFinalMarkdownHtml),
          highlightJobs: highlight.mock.calls.length,
          revision: index.sourceRevision(),
          uncachedRenders:
            markdownAugmentCacheDiagnostics().workStarts - workStarts,
        };
      } finally {
        index.release();
      }
    }

    const first = await catchUp();
    expect(first.diagnostics).toMatchObject({
      cacheMisses: messages.length,
      unretainedCount: 0,
    });
    expect(first.highlightJobs).toBeGreaterThanOrEqual(messages.length);
    for (const html of first.html) {
      expect(html).toContain('data-ya-path="src/probe.ts"');
      expect(html).toContain(`data-ya-path="${absolutePath}"`);
      expect(html).toContain(`data-ya-path="${homePath}"`);
      expect(html).toContain("var(--shiki-");
    }

    const second = await catchUp();
    expect(second.html).toEqual(first.html);
    expect(second.diagnostics).toMatchObject({
      cacheHits: messages.length,
      cacheMisses: 0,
      unretainedCount: 0,
    });
    expect(second.highlightJobs).toBe(0);
    expect(second.uncachedRenders).toBe(0);

    await Promise.all(externalPaths.map((path) => rm(path)));
    const removed = await catchUp();
    for (const html of removed.html) {
      expect(html).toContain('data-ya-path="src/probe.ts"');
      expect(html).not.toContain(`data-ya-path="${absolutePath}"`);
      expect(html).not.toContain(`data-ya-path="${homePath}"`);
      expect(html).toContain(`<code>${absolutePath}</code>`);
      expect(html).toContain("~/home.ts");
    }

    await writeExternalFiles();
    const recreated = await catchUp();
    expect(recreated.html).toEqual(first.html);
    for (const settled of [removed, recreated]) {
      expect(settled.revision).toBe(second.revision);
      expect(settled.diagnostics.cacheHits).toBe(messages.length);
      expect(settled.diagnostics.cacheMisses).toBe(0);
      expect(settled.highlightJobs).toBe(0);
      expect(settled.uncachedRenders).toBe(0);
    }
  } finally {
    __test__.resetMarkdownHtmlCache();
    invalidateProjectPathIndex(projectPath);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await highlightWorker.close();
    await rm(root, { recursive: true, force: true });
  }
});
