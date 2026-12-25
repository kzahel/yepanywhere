import type { DraftStore } from "../drafts/DraftStore.js";
import { getLogger } from "../logging/logger.js";
import { listHostedProviderRuntimes } from "../sdk/providers/provider-runtime-host.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { AttachmentStagingService } from "../uploads/AttachmentStagingService.js";
import { RendezCompose } from "./RendezCompose.js";
import { RendezDraftDelivery } from "./RendezDraftDelivery.js";
import { RendezWatchService } from "./RendezWatchService.js";
import { onRendezUserTurn } from "./rendezActivity.js";
import { createRendezSessions } from "./rendezSessions.js";
import type { ServerSettingsService } from "./ServerSettingsService.js";

/** The AppOptions service Rendez is configured from. */
interface RendezServiceOptions {
  serverSettingsService?: ServerSettingsService;
}

interface RendezServiceDeps {
  draftStore: DraftStore | undefined;
  attachmentStagingService: AttachmentStagingService;
  /** Asked at each watch pass: the supervisor is constructed after this. */
  getSupervisor: () => Supervisor;
}

/**
 * The Rendez watch over this server's live projects, with the drafts it can
 * compose into. The caller closes the compose, then the delivery, then the
 * watch.
 */
export function createRendezServices(
  options: RendezServiceOptions,
  { draftStore, attachmentStagingService, getSupervisor }: RendezServiceDeps,
) {
  const rendezCompose =
    draftStore && options.serverSettingsService && process.platform !== "win32"
      ? new RendezCompose(
          draftStore,
          attachmentStagingService,
          () => rendezWatch,
        )
      : undefined;
  const rendezDraftDelivery =
    rendezCompose && draftStore
      ? new RendezDraftDelivery(draftStore, attachmentStagingService)
      : undefined;
  const rendezWatch: RendezWatchService | undefined =
    options.serverSettingsService
      ? new RendezWatchService(
          options.serverSettingsService,
          async () => {
            const paths = new Set(
              getSupervisor()
                .getAllProcesses()
                .filter((process) => process.isProcessAlive === true)
                .map((process) => process.projectPath),
            );
            try {
              for (const runtime of await listHostedProviderRuntimes()) {
                if (runtime.state !== "closing") paths.add(runtime.projectPath);
              }
            } catch (error) {
              getLogger().warn(
                { error: String(error) },
                "Rendez provider inventory unavailable; using local live sessions",
              );
            }
            return [...paths].map((path) => ({ path }));
          },
          createRendezSessions(
            () => getSupervisor().getAllProcesses(),
            () => options.serverSettingsService?.getSetting("rendez")?.delivery,
            rendezCompose
              ? (project, target) => rendezCompose.route(project, target)
              : undefined,
            rendezDraftDelivery,
          ),
          onRendezUserTurn,
        )
      : undefined;
  return { rendezCompose, rendezDraftDelivery, rendezWatch };
}
