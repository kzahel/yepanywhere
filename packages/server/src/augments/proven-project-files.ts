import { tryClaimProjectPathIndex } from "../projects/projectPathIndex.js";
import { hostPathLookupRoots } from "./host-path-lookups.js";
import type { SafeMarkdownRenderOptions } from "./safe-markdown.js";

/**
 * Render for a reader who may not have paths `stat`ed on their behalf, with the
 * project files the text names proven first.
 *
 * Rendering is synchronous, and there the project path index answers only from
 * cache. So the first pass reports the files it could not prove, the index
 * looks them up asynchronously, never following a symlink, and a second pass
 * renders with the answers. Any other reader's text renders once, as it is.
 */
export async function renderWithProvenProjectFiles<T>(
  options: SafeMarkdownRenderOptions,
  render: (options: SafeMarkdownRenderOptions) => T | Promise<T>,
): Promise<T> {
  const links = options.projectFileLinks;
  if (
    !links ||
    links.fileExists ||
    links.pathDiscovery === "known-only" ||
    !hostPathLookupRoots(options)
  ) {
    return render(options);
  }
  const claimed = links.index
    ? null
    : await tryClaimProjectPathIndex(links.projectPath);
  const index = links.index ?? claimed;
  if (!index) return render(options);
  try {
    const unproven = new Set<string>();
    const provenOptions: SafeMarkdownRenderOptions = {
      ...options,
      projectFileLinks: { ...links, index },
      onUnprovenFile: (relativePath) => unproven.add(relativePath),
    };
    const html = await render(provenOptions);
    if (unproven.size === 0) return html;
    try {
      await index.findExisting([...unproven]);
    } catch {
      // Links are advisory; an unavailable index must not fail the render.
      return html;
    }
    return await render(provenOptions);
  } finally {
    claimed?.release();
  }
}
