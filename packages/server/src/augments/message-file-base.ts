import type { SafeMarkdownRenderOptions } from "./safe-markdown.js";

/**
 * Give conversation prose a directory for its relative file links: the
 * project, unless the message records another one. `null` marks a message
 * whose files are on another computer, so none of its relative links open
 * here. Public shares get no base, since the links would disclose local paths.
 */
export function withMessageFileBase(
  options: SafeMarkdownRenderOptions | undefined,
  message?: { codexFileLinkBase?: unknown },
): SafeMarkdownRenderOptions | undefined {
  const project = options?.projectFileLinks;
  if (!project || project.publicShare) return options;
  const own = message?.codexFileLinkBase;
  if (own === null) return { ...options, messageFileBasePath: undefined };
  return {
    ...options,
    messageFileBasePath: typeof own === "string" ? own : project.projectPath,
  };
}
