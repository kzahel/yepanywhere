import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { isAutomaticSessionResumeAllowed } from "../sessions/resume-exemption.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { ServerSettingsService } from "./ServerSettingsService.js";
import {
  type SessionWakeDeliveryResult,
  type SessionWakeLogger,
  SessionWakeService,
  type SessionWakeWaits,
} from "./SessionWakeService.js";

/** The AppOptions values session wake reads. */
interface SessionWakeOptions {
  sessionMetadataService?: SessionMetadataService;
  serverSettingsService?: ServerSettingsService;
  sessionWakeSecret?: Uint8Array;
  sessionWakeLogger?: SessionWakeLogger;
}

interface SessionWakeDeps {
  scanner: ProjectScanner;
  /** Asked at each delivery: the supervisor is constructed after this. */
  getSupervisor: () => Supervisor;
  settleWaits: (sessionId: string, waits: SessionWakeWaits) => void;
}

/**
 * The wake service, delivering each accepted wake as an automatic turn.
 * Without a wake secret there are no wake credentials, so it is undefined.
 */
export function createSessionWakeService(
  options: SessionWakeOptions,
  { scanner, getSupervisor, settleWaits }: SessionWakeDeps,
) {
  return options.sessionWakeSecret
    ? new SessionWakeService({
        secret: options.sessionWakeSecret,
        logger: options.sessionWakeLogger,
        settleWaits,
        isEnabled: (sessionId) => {
          const sessionOverride =
            options.sessionMetadataService?.getMetadata(
              sessionId,
            )?.wakeTurnsEnabled;
          return (
            sessionOverride ??
            options.serverSettingsService?.getSetting("wakeTurnsEnabled") ??
            false
          );
        },
        deliver: async ({
          sessionId,
          text,
        }): Promise<SessionWakeDeliveryResult> => {
          const metadata =
            options.sessionMetadataService?.getMetadata(sessionId);
          if (metadata?.automationPausedUntilUserTurn === true) {
            return {
              accepted: false,
              status: 409,
              error: "Session automation is paused until the next user turn",
            };
          }
          const supervisor = getSupervisor();
          const live = supervisor.getProcessForSession(sessionId);
          let projectPath = live?.projectPath;
          if (!projectPath) {
            if (
              metadata?.isArchived ||
              !isAutomaticSessionResumeAllowed(metadata)
            ) {
              return {
                accepted: false,
                status: 409,
                error: "Session is not eligible for automatic resume",
              };
            }
            if (!metadata?.workingProjectId) {
              return {
                accepted: false,
                status: 404,
                error: "Session project could not be resolved",
              };
            }
            const project = await scanner.getProject(metadata.workingProjectId);
            if (!project) {
              return {
                accepted: false,
                status: 404,
                error: "Session project could not be resolved",
              };
            }
            projectPath = project.path;
          }

          const resumed = await supervisor.resumeSession(
            sessionId,
            projectPath,
            {
              text,
              automaticSource: "wake",
              metadata: { origin: "automation" },
            },
          );
          if ("error" in resumed) {
            return {
              accepted: false,
              status: 503,
              error: "Session queue is full",
            };
          }
          return { accepted: true };
        },
      })
    : undefined;
}
