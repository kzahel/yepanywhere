import type { AppSession, UrlProjectId } from "@yep-anywhere/shared";
import type { Context } from "hono";
import { decodeProjectId } from "../projects/paths.js";
import {
  PublicShareCaptureError,
  type PublicShareCapture,
} from "../services/PublicShareService.js";
import type { Message } from "../supervisor/types.js";
import type { PublicShareLiveSubagent } from "../services/public-share-members.js";
import type { PublicShareSource } from "../services/PublicShareRevisionRepository.js";
import {
  loadPublicShareSubagent,
  type PublicShareCaptureDeps,
} from "./public-share-access.js";
import { augmentPublicShareMessages } from "./public-share-augments.js";
import {
  buildDirectPublicSharePresentation,
  extendPublicSharePresentationFromProjectRoot,
} from "./public-share-project-files.js";

export function captureCompletePublicShare(
  deps: PublicShareCaptureDeps,
  projectId: UrlProjectId,
  sessionId: string,
): Promise<PublicShareCapture | null> {
  return captureSession(deps, projectId, () =>
    deps.loadCompleteSession(projectId, sessionId),
  );
}

/**
 * Captures what a subagent has written so far. A subagent works through one
 * request, so unlike a session it has no finished turn to stop at, and one that
 * has written nothing yet cannot be captured.
 */
export function capturePublicShareSubagent(
  deps: PublicShareCaptureDeps,
  parent: PublicShareSource,
  { nativeId, source, title }: PublicShareLiveSubagent,
): Promise<PublicShareCapture | null> {
  return captureSession(deps, parent.projectId, async () => {
    const session = await loadPublicShareSubagent(deps, {
      source,
      title,
      subagent: { parent, nativeId },
    });
    return session?.messages.length ? session : null;
  });
}

async function captureSession(
  deps: Pick<PublicShareCaptureDeps, "publicShareService" | "dataDir">,
  projectId: UrlProjectId,
  load: () => Promise<AppSession | null>,
): Promise<PublicShareCapture | null> {
  const capture = await deps.publicShareService.captureCompleteSession(
    async () => {
      const session = await load();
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
    return c.json({ error: error.message, retryable: error.retryable }, 409);
  }
  throw error;
}
