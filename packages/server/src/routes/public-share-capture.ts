import type { UrlProjectId } from "@yep-anywhere/shared";
import type { Context } from "hono";
import { augmentProjectPathLinksInMessage } from "../augments/finalized-message-augmenter.js";
import { augmentTextBlocks } from "../augments/markdown-augments.js";
import { decodeProjectId } from "../projects/paths.js";
import { tryClaimProjectPathIndex } from "../projects/projectPathIndex.js";
import {
  PublicShareCaptureError,
  type PublicShareCapture,
} from "../services/PublicShareService.js";
import { augmentEditToolUses } from "../sessions/persisted-augments.js";
import type { Message } from "../supervisor/types.js";
import type { PublicShareRoutesDeps } from "./public-share-access.js";
import {
  buildDirectPublicSharePresentation,
  extendPublicSharePresentationFromProjectRoot,
} from "./public-share-project-files.js";

/**
 * Render share transcript markdown with the same project-file links the
 * authenticated session shows.
 *
 * The share serves the project files its session mentions, so a path the
 * session names is a path the viewer may open. Only in-project paths the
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
        augmentProjectPathLinksInMessage(
          message as unknown as Record<string, unknown>,
          safeMarkdownOptions,
        ).catch(() => {
          // Path links are advisory; a frozen or unreadable message must not
          // fail the share response that carries it.
        }),
      ),
    ]);
  } finally {
    pathIndex?.release();
  }
}

export async function captureCompletePublicShare(
  deps: Pick<
    PublicShareRoutesDeps,
    "loadCompleteSession" | "publicShareService" | "dataDir"
  >,
  projectId: UrlProjectId,
  sessionId: string,
): Promise<PublicShareCapture | null> {
  const capture = await deps.publicShareService.captureCompleteSession(
    async () => {
      const session = await deps.loadCompleteSession(projectId, sessionId);
      if (session) {
        await augmentPublicShareMessages(
          session.messages as Message[],
          projectId,
        );
      }
      return session;
    },
  );
  if (!capture) return null;

  const projectRoot = decodeProjectId(projectId);
  const presentation = buildDirectPublicSharePresentation(
    capture.snapshot,
    projectRoot,
    projectId,
    deps.dataDir,
  );
  return {
    ...capture,
    projectRoot,
    presentation,
    derivePresentationFromProjectRoot: (capturedProjectRoot, captureFile) =>
      extendPublicSharePresentationFromProjectRoot(
        presentation,
        capturedProjectRoot,
        projectId,
        projectRoot,
        captureFile,
      ),
  };
}

export function publicShareCaptureErrorResponse(
  c: Context,
  error: unknown,
): Response | never {
  if (error instanceof PublicShareCaptureError) {
    return c.json({ error: error.message, retryable: true }, 409);
  }
  throw error;
}
