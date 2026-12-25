import type { SessionMetadataService } from "../metadata/index.js";
import type { Process } from "./Process.js";
import { persistedSandboxFromProcess } from "./sessionSandboxMetadata.js";

/** Save a sandboxed process's boundary, or stop it before it does any work. */
export async function persistProcessSandboxOrAbort(
  sessionMetadataService:
    | Pick<SessionMetadataService, "setSessionSandbox">
    | undefined,
  process: Process,
): Promise<void> {
  if (process.sandboxEnforcement?.effective !== "project-write") {
    return;
  }
  if (!process.sandboxStateKey || !sessionMetadataService) {
    await process.abort();
    throw new Error(
      "Sandboxed sessions require durable session metadata before provider work begins.",
    );
  }
  try {
    await sessionMetadataService.setSessionSandbox(process.sessionId, {
      ...persistedSandboxFromProcess(process),
      level: "project-write",
    });
  } catch (error) {
    await process.abort();
    throw new Error(
      `Failed to persist session sandbox metadata: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}
