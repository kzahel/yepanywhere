import type { Process } from "./Process.js";
import { persistedSandboxFromProcess } from "./sessionSandboxMetadata.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import type { ProviderName } from "@yep-anywhere/shared";

/** File a helper's transcript fork under its source session, out of view. */
export async function archiveHelperFork(
  host: Pick<SupervisorOptions, "eventBus" | "sessionMetadataService">,
  childSessionId: string,
  sourceSessionId: string,
  title: string,
  providerName: ProviderName,
  process: Process,
): Promise<void> {
  if (!host.sessionMetadataService) {
    return;
  }
  await host.sessionMetadataService.updateMetadata(childSessionId, {
    title,
    archived: true,
    forkedFromSessionId: sourceSessionId,
  });
  host.eventBus?.emit({
    type: "session-metadata-changed",
    sessionId: childSessionId,
    title,
    archived: true,
    forkedFromSessionId: sourceSessionId,
    projectId: process.projectId,
    timestamp: new Date().toISOString(),
  });
  await host.sessionMetadataService.setProvider(childSessionId, providerName);
  await host.sessionMetadataService.setRequestedModel(
    childSessionId,
    process.requestedModel,
  );
  if (
    process.sandboxEnforcement?.effective === "project-write" &&
    process.sandboxStateKey
  ) {
    await host.sessionMetadataService.setSessionSandbox(childSessionId, {
      ...persistedSandboxFromProcess(process, providerName),
      level: "project-write",
    });
  }
}
