import type { UrlProjectId } from "@yep-anywhere/shared";
import { augmentProjectPathLinksInMessage } from "../augments/finalized-message-augmenter.js";
import { augmentTextBlocks } from "../augments/markdown-augments.js";
import { decodeProjectId } from "../projects/paths.js";
import { tryClaimProjectPathIndex } from "../projects/projectPathIndex.js";
import { augmentEditToolUses } from "../sessions/persisted-augments.js";
import type { Message } from "../supervisor/types.js";

/**
 * Render share transcript markdown with the same project-file links the
 * authenticated session shows.
 *
 * The share serves the project files its session links, so a path linked here
 * is a path the viewer may open. Only in-project paths the
 * server confirms exist become links: no absolute-path resolver is supplied,
 * which is what keeps files outside the project root plain text.
 */
export async function augmentPublicShareMessages(
  messages: Message[],
  projectId: UrlProjectId,
): Promise<void> {
  let projectPath: string;
  try {
    projectPath = decodeProjectId(projectId);
  } catch {
    await Promise.all([
      augmentTextBlocks(messages),
      augmentEditToolUses(messages),
    ]);
    return;
  }

  const pathIndex = await tryClaimProjectPathIndex(projectPath);
  const safeMarkdownOptions = {
    projectFileLinks: {
      projectId,
      projectPath,
      publicShare: true,
      ...(pathIndex ? { index: pathIndex } : {}),
    },
  };
  try {
    await Promise.all([
      augmentTextBlocks(messages, safeMarkdownOptions),
      augmentEditToolUses(messages),
      // Command text, string tool results, and user turns carry their path
      // targets as data rather than markup; the share client turns those into
      // the same share file links.
      ...messages.map((message) =>
        augmentProjectPathLinksInMessage(message, safeMarkdownOptions).catch(
          () => {
            // Path links are advisory; a frozen or unreadable message must not
            // fail the share response that carries it.
          },
        ),
      ),
    ]);
  } finally {
    pathIndex?.release();
  }
}
