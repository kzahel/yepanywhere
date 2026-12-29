/**
 * Markdown augments - Render complete markdown text blocks to HTML
 *
 * This module provides functions to render full markdown text to HTML
 * with shiki syntax highlighting. Used when loading historical messages
 * to ensure identical rendering to the streaming path.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { isClaudeNarrationBlock } from "@yep-anywhere/shared/transcript/narration";
import {
  YA_ASK_MARKER,
  proseWithoutYaAsks,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { SourceVersionedSingleFlight } from "../lib/sourceVersionedSingleFlight.js";
import {
  type AugmentGenerator,
  createAugmentGenerator,
} from "./augment-generator.js";
import { BlockDetector } from "./block-detector.js";
import {
  citationOptionsForMessages,
  citationOptionsForText,
} from "./citation-sources.js";
import { withMessageFileBase } from "./message-file-base.js";
import {
  linkifyProjectPaths,
  prepareProjectPathLinks,
  type ProjectPathLinkOptions,
  resolveShapedPaths,
} from "./project-path-links.js";
import { hostPathLookupRoots } from "./host-path-lookups.js";
import { renderWithProvenProjectFiles } from "./proven-project-files.js";
import {
  collectMarkdownHeadingSlugs,
  type SafeMarkdownRenderOptions,
} from "./safe-markdown.js";

// Singleton generator instance (initialized lazily)
let generatorPromise: Promise<AugmentGenerator> | null = null;

const MAX_RETAINED_MARKDOWN_HTML_BYTES = 32 * 1024 * 1024;

/** Why a rendered body was not kept, so its next read renders it again. */
export type MarkdownUnretainedReason =
  /** Inline images embed file bytes that have no revision of their own. */
  | "inline_local_images"
  | "no_path_index"
  | "path_index_unavailable"
  | "unversioned_lookup"
  /** Highlighting was cut short, so a later render can do better. */
  | "degraded_highlight"
  /** The project path index moved while the body rendered. */
  | "source_changed"
  | "over_budget";

interface CachedMarkdownHtml {
  html: string;
  retainedBytes: number;
  /** Absent when the result may be kept. */
  unretainedReason?: MarkdownUnretainedReason;
  needsPathLinking?: boolean;
}

function createMarkdownHtmlOwner(): SourceVersionedSingleFlight<
  string,
  CachedMarkdownHtml
> {
  return new SourceVersionedSingleFlight({
    acceptUnretainedWhenStale: true,
    maxRetainedBytes: MAX_RETAINED_MARKDOWN_HTML_BYTES,
    estimateBytes: (value) => value.retainedBytes,
    shouldRetain: (value) => value.unretainedReason === undefined,
  });
}

let markdownHtmlOwner = createMarkdownHtmlOwner();
let fileExistsIdentityClock = 0;
let fileExistsIdentities = new WeakMap<(...args: never[]) => unknown, number>();

type MarkdownAugmentCacheResult = "hit" | "joined" | "miss";

/** `unretainedReason` is present exactly when `retained` is false. */
export type MarkdownAugmentCacheObserver = (
  result: MarkdownAugmentCacheResult,
  retained: boolean,
  unretainedReason?: MarkdownUnretainedReason,
) => void;

const markdownCacheObserver =
  new AsyncLocalStorage<MarkdownAugmentCacheObserver>();

export function observeMarkdownAugmentCache<T>(
  observer: MarkdownAugmentCacheObserver,
  work: () => Promise<T>,
): Promise<T> {
  return markdownCacheObserver.run(observer, work);
}

function fileExistsIdentity(
  fileExists:
    | ((absolutePath: string, relativePath: string) => boolean)
    | ((paths: readonly string[]) => ReadonlySet<string>)
    | ((paths: readonly string[]) => Promise<ReadonlySet<string>>)
    | undefined,
): number | null {
  if (!fileExists) return null;
  const callback = fileExists as (...args: never[]) => unknown;
  const existing = fileExistsIdentities.get(callback);
  if (existing !== undefined) return existing;
  fileExistsIdentityClock += 1;
  fileExistsIdentities.set(callback, fileExistsIdentityClock);
  return fileExistsIdentityClock;
}

function markdownCacheKey(
  markdown: string,
  options: SafeMarkdownRenderOptions | undefined,
): string {
  const projectLinks = options?.projectFileLinks;
  return JSON.stringify([
    markdown,
    options?.localFileBasePath ?? null,
    options?.messageFileBasePath ?? null,
    options?.localHomePaths ?? false,
    options?.inlineLocalImages ?? false,
    options?.quartoMarkdown ?? false,
    options?.siteRelativeReferences ?? false,
    options?.documentAnchors ?? null,
    [...(options?.citationSources ?? [])],
    hostPathLookupRoots(options) ?? null,
    projectLinks?.projectId ?? null,
    projectLinks?.projectPath ?? null,
    projectLinks?.pathDiscovery ?? "resolve",
    projectLinks?.publicShare ?? false,
    fileExistsIdentity(projectLinks?.fileExists),
    fileExistsIdentity(projectLinks?.knownAbsoluteFilePaths),
    fileExistsIdentity(projectLinks?.resolveAbsoluteFilePaths),
  ]);
}

function markdownSourceVersion(
  options: SafeMarkdownRenderOptions | undefined,
): string {
  const index = options?.projectFileLinks?.index;
  return index ? `project-paths:${index.sourceRevision()}` : "static";
}

/**
 * Get or create the shared AugmentGenerator instance.
 */
async function getGenerator(): Promise<AugmentGenerator> {
  if (!generatorPromise) {
    generatorPromise = createAugmentGenerator();
  }
  return generatorPromise;
}

/**
 * Render markdown text to HTML with syntax highlighting.
 *
 * This uses the same BlockDetector and AugmentGenerator as the streaming
 * path, ensuring identical output for the same input.
 *
 * When the caller supplies a project path index, bare project-relative paths in
 * the prose become local-file links too, decided by the same membership test
 * that already governs inline-code references. That runs here rather than on the
 * streaming coordinator's per-delta path: this is per completed body, so no
 * filesystem-backed pass lands at token rate.
 *
 * @param markdown - The markdown text to render
 * @returns The rendered HTML string
 */
async function renderMarkdownToHtmlUncached(
  markdown: string,
  key: string,
  safeMarkdownOptions: SafeMarkdownRenderOptions,
  pathLinkOptions: ProjectPathLinkOptions | undefined,
): Promise<CachedMarkdownHtml> {
  if (!markdown.trim()) {
    return {
      html: "",
      retainedBytes: Buffer.byteLength(key),
    };
  }

  const projectLinks = safeMarkdownOptions?.projectFileLinks;
  const index = projectLinks?.index;
  // Inline images embed mutable file bytes. They may share in-flight work but
  // stay outside retained Markdown HTML until they have their own content
  // revision fence.
  let unretainedReason: MarkdownUnretainedReason | undefined =
    safeMarkdownOptions?.inlineLocalImages
      ? "inline_local_images"
      : projectLinks && !index
        ? "no_path_index"
        : undefined;
  const markUnversionedLookup = (): void => {
    unretainedReason ??= "unversioned_lookup";
    projectLinks?.onUnversionedLookup?.();
  };
  if (index && projectLinks?.pathDiscovery !== "known-only") {
    try {
      // Before rendering, so the synchronous membership questions the inline-code
      // linker asks mid-render are answered from cache.
      if (!(await resolveShapedPaths(markdown, index))) {
        markUnversionedLookup();
      }
    } catch {
      // Path links are advisory; an unavailable index must not fail the render.
      unretainedReason ??= "path_index_unavailable";
      markUnversionedLookup();
    }
  }

  const renderOptions = projectLinks
    ? {
        ...safeMarkdownOptions,
        projectFileLinks: {
          ...projectLinks,
          onUnversionedLookup: markUnversionedLookup,
        },
      }
    : safeMarkdownOptions;

  const generator = await getGenerator();
  const detector = new BlockDetector();

  // Feed the entire markdown text at once
  const completedBlocks = detector.feed(markdown);

  // Flush any remaining content
  const finalBlocks = detector.flush();

  // Combine all blocks
  const allBlocks = [...completedBlocks, ...finalBlocks];

  // Render each block and concatenate HTML. A document's blocks continue each
  // other's heading slugs, so ids match a single render.
  const renderBlocks = async (options: SafeMarkdownRenderOptions) => {
    const { documentAnchors } = options;
    const precedingHeadingSlugs = [
      ...(documentAnchors?.precedingHeadingSlugs ?? []),
    ];
    const htmlParts: string[] = [];
    for (let i = 0; i < allBlocks.length; i++) {
      const block = allBlocks[i];
      if (!block) continue;
      const blockOptions = documentAnchors
        ? {
            ...options,
            documentAnchors: {
              precedingHeadingSlugs: [...precedingHeadingSlugs],
            },
          }
        : { ...options, endsMessage: i === allBlocks.length - 1 };
      const augment = await generator.processBlock(block, i, blockOptions);
      if (augment.degraded) unretainedReason ??= "degraded_highlight";
      htmlParts.push(augment.html);
      if (documentAnchors) {
        precedingHeadingSlugs.push(
          ...collectMarkdownHeadingSlugs(block.content),
        );
      }
    }
    return htmlParts.join("\n");
  };

  let html = await renderWithProvenProjectFiles(renderOptions, renderBlocks);
  const pathLinks = pathLinkOptions
    ? prepareProjectPathLinks(html, {
        ...pathLinkOptions,
        onUnversionedLookup: markUnversionedLookup,
      })
    : undefined;
  // External path answers (including negative ones) can change without a
  // project index revision. Keep the pre-link HTML so they can be checked
  // again without parsing Markdown or highlighting code again.
  const needsPathLinking = pathLinks?.hasAbsoluteCandidates ?? false;
  if (pathLinks && !needsPathLinking) html = await pathLinks.link();
  return {
    html,
    retainedBytes: Buffer.byteLength(key) + Buffer.byteLength(html),
    ...(unretainedReason ? { unretainedReason } : {}),
    needsPathLinking,
  };
}

function projectPathLinkOptions(
  options: SafeMarkdownRenderOptions,
): ProjectPathLinkOptions | undefined {
  const links = options.projectFileLinks;
  if (!links?.index) return undefined;
  return {
    projectId: links.projectId,
    projectPath: links.projectPath,
    index: links.index,
    pathDiscovery: links.pathDiscovery,
    gateLookupsByShape: true,
    mentionedDirectories: !links.publicShare,
    onUnversionedLookup: links.onUnversionedLookup,
    knownAbsoluteFilePaths: links.knownAbsoluteFilePaths,
    resolveAbsoluteFilePaths: links.resolveAbsoluteFilePaths,
  };
}

export async function renderMarkdownToHtml(
  markdown: string,
  safeMarkdownOptions?: SafeMarkdownRenderOptions,
): Promise<string> {
  safeMarkdownOptions = {
    ...safeMarkdownOptions,
    ...citationOptionsForText(markdown, safeMarkdownOptions),
  };
  const key = markdownCacheKey(markdown, safeMarkdownOptions);
  const pathLinkOptions = projectPathLinkOptions(safeMarkdownOptions);
  const compute = () =>
    renderMarkdownToHtmlUncached(
      markdown,
      key,
      safeMarkdownOptions,
      pathLinkOptions,
    );
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const sourceVersion = markdownSourceVersion(safeMarkdownOptions);
    const isCurrent = () =>
      markdownSourceVersion(safeMarkdownOptions) === sourceVersion;
    const result = await markdownHtmlOwner.run({
      key,
      sourceVersion,
      compute,
      isCurrent,
    });
    if (result.status === "stale") continue;
    let { html } = result.value;
    if (result.value.needsPathLinking && pathLinkOptions) {
      html = await linkifyProjectPaths(html, pathLinkOptions);
      if (!isCurrent()) continue;
    }
    markdownCacheObserver.getStore()?.(
      result.status === "computed" ? "miss" : result.status,
      result.retained,
      result.retained
        ? undefined
        : (result.value.unretainedReason ?? "over_budget"),
    );
    return html;
  }

  // Continuous watcher churn must not prevent the response itself. The direct
  // result is deliberately outside retention after two fenced attempts.
  markdownCacheObserver.getStore()?.("miss", false, "source_changed");
  const result = await compute();
  return result.needsPathLinking && pathLinkOptions
    ? linkifyProjectPaths(result.html, pathLinkOptions)
    : result.html;
}

export function markdownAugmentCacheDiagnostics() {
  return markdownHtmlOwner.getStats();
}

export const __test__ = {
  resetMarkdownHtmlCache: (): void => {
    markdownHtmlOwner.clear();
    markdownHtmlOwner = createMarkdownHtmlOwner();
    fileExistsIdentities = new WeakMap();
    fileExistsIdentityClock = 0;
  },
};

/**
 * Augment assistant text and retained compact summaries with pre-rendered HTML.
 *
 * Adds `_html` to assistant text blocks or to a compact boundary's retained
 * summary, using the same Markdown and syntax highlighting pipeline.
 *
 * @param messages - Array of messages from session (mutated in place)
 */
export async function augmentTextBlocks(
  messages: Array<{
    type?: string;
    subtype?: unknown;
    compactSummaryText?: unknown;
    staysIfReplyIsCut?: unknown;
    narration_block_indexes?: unknown;
    codexFileLinkBase?: unknown;
    message?: { content?: unknown };
    content?: unknown;
  }>,
  baseMarkdownOptions?: SafeMarkdownRenderOptions,
): Promise<void> {
  const sharedMarkdownOptions = {
    ...baseMarkdownOptions,
    ...citationOptionsForMessages(messages, baseMarkdownOptions),
  };
  // Process all messages in parallel
  const messagePromises = messages.map(async (msg) => {
    const safeMarkdownOptions = withMessageFileBase(sharedMarkdownOptions, msg);
    // Compaction handoffs are Markdown too, but their chip label and raw
    // provider metadata must stay outside the prose renderer.
    if (
      msg.type === "system" &&
      msg.subtype === "compact_boundary" &&
      typeof msg.compactSummaryText === "string" &&
      msg.compactSummaryText.trim()
    ) {
      try {
        (msg as { _html?: string })._html = await renderMarkdownToHtml(
          msg.compactSummaryText.trim(),
          safeMarkdownOptions,
        );
      } catch {
        // Keep the original summary readable if augmentation fails.
      }
      return;
    }
    // Only process assistant messages
    if (msg.type !== "assistant") return;

    // Keep the full augment for readers without answer cards (including
    // public shares). Card readers need the same Markdown pipeline and links.
    async function renderProse(target: object, text: string) {
      if (!text.includes(YA_ASK_MARKER)) return;
      const prose = proseWithoutYaAsks(text);
      if (!prose || prose === text) return;
      Object.assign(target, {
        _askProseHtml: await renderMarkdownToHtml(prose, safeMarkdownOptions),
      });
    }

    // Get content from nested message object (SDK structure) or top-level
    const content = msg.message?.content ?? msg.content;
    if (typeof content === "string") {
      if (!content.trim()) return;
      try {
        const html = await renderMarkdownToHtml(content, safeMarkdownOptions);
        (msg as { _html?: string })._html = html;
        if (msg.message && typeof msg.message === "object") {
          (msg.message as { _html?: string })._html = html;
        }
        await renderProse(msg, content);
      } catch {
        // Ignore errors during augmentation
      }
      return;
    }

    if (!Array.isArray(content)) return;

    // Process all text blocks (and Claude narration thinking blocks) in the message
    const blockPromises = content.map(async (block, blockIndex) => {
      const textToRender =
        block?.type === "text" && typeof block.text === "string"
          ? block.text
          : block &&
              isClaudeNarrationBlock(
                msg as Record<string, unknown>,
                block as Record<string, unknown>,
                blockIndex,
              ) &&
              typeof (block as { thinking?: unknown }).thinking === "string"
            ? (block as { thinking: string }).thinking
            : null;
      if (textToRender && textToRender.trim() !== "") {
        try {
          const html = await renderMarkdownToHtml(
            textToRender,
            safeMarkdownOptions,
          );
          (block as { _html?: string })._html = html;
          if (block.type === "text") await renderProse(block, textToRender);
        } catch {
          // Ignore errors during augmentation
        }
      }
    });

    await Promise.all(blockPromises);
  });

  await Promise.all(messagePromises);
}
