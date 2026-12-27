import type { AgentServerAccess } from "../auth/AgentServerTokens.js";
import { getLogger } from "../logging/logger.js";
import type { Process } from "./Process.js";
import type { SupervisorOptions } from "./supervisor-options.js";

/**
 * The operator token and Agent API access each launch receives, held for the
 * life of its process and revoked with it or when the setting turns off.
 */
export class AgentAccessLeases {
  /** Advanced by each revocation, so a launch in progress can tell. */
  agentApiEpoch = 0;
  peerApiEpoch = 0;
  /** Live-process lifecycle bounds this map, including hosted proxy sessions. */
  private readonly agentApiSessions = new Map<
    string,
    {
      revokeAgentApiAccess?: () => void | Promise<void>;
      revokePeerAgentApiAccess?: (grantId?: string) => void | Promise<void>;
    }
  >();
  /** Each live process's operator API token, revoked when it unregisters. */
  private readonly agentServerAccessByProcess = new Map<
    string,
    AgentServerAccess
  >();

  constructor(
    private readonly host: Pick<
      SupervisorOptions,
      "getAgentApiAccess" | "mintAgentServerAccess"
    >,
  ) {}

  /** The provider owner ends the API lease; only the token is revoked here. */
  forgetProcess(processId: string): void {
    this.agentApiSessions.delete(processId);
    this.agentServerAccessByProcess.get(processId)?.revoke();
    this.agentServerAccessByProcess.delete(processId);
  }

  /**
   * An operator API token for a launch that may hold one: outside any YA
   * session sandbox. A limited user's launch is always sandboxed.
   */
  agentServerAccessForLaunch(
    sandboxed: boolean,
  ): AgentServerAccess | undefined {
    if (sandboxed) return undefined;
    return this.host.mintAgentServerAccess?.();
  }

  agentApiForLaunch(sandboxed: boolean) {
    if (sandboxed) return {};
    const access = this.host.getAgentApiAccess?.();
    return access
      ? {
          agentApi: {
            serverId: access.serverId,
            management: access.management,
            peerAccess: access.peerAccess,
            peerGrantId: access.peerGrantId,
            commandGuide: access.commandGuide,
          },
          onAgentApiRead: access.read,
        }
      : {};
  }

  async revokeAgentApiAccess(serverId?: string): Promise<void> {
    this.agentApiEpoch++;
    await Promise.all([
      import("../sdk/providers/provider-runtime-host.js").then((module) =>
        serverId ? module.revokeHostedAgentApiAccess(serverId) : undefined,
      ),
      ...[...this.agentApiSessions.values()].map((session) =>
        session.revokeAgentApiAccess?.(),
      ),
    ]);
  }

  async revokePeerAgentApiAccess(
    serverId: string,
    grantId: string,
  ): Promise<void> {
    this.peerApiEpoch++;
    await Promise.all([
      import("../sdk/providers/provider-runtime-host.js").then((module) =>
        module.revokeHostedPeerAgentApiAccess(serverId, grantId),
      ),
      ...[...this.agentApiSessions.values()].map((session) =>
        session.revokePeerAgentApiAccess?.(grantId),
      ),
    ]);
  }

  holdAgentApiSession(
    process: Process,
    session: {
      revokeAgentApiAccess?: () => void | Promise<void>;
      revokePeerAgentApiAccess?: (grantId?: string) => void | Promise<void>;
    },
    launchEpoch: number,
    peerEpoch: number,
  ) {
    if (session.revokeAgentApiAccess) {
      this.agentApiSessions.set(process.id, session);
      if (
        peerEpoch !== this.peerApiEpoch ||
        !this.host.getAgentApiAccess?.()?.peerAccess
      )
        void Promise.resolve(session.revokePeerAgentApiAccess?.()).catch(
          (error) => getLogger().error({ error }, "Peer API revocation failed"),
        );
      if (
        launchEpoch !== this.agentApiEpoch ||
        !this.host.getAgentApiAccess?.()
      )
        void Promise.resolve(session.revokeAgentApiAccess()).catch((error) =>
          getLogger().error({ error }, "Agent API revocation failed"),
        );
    }
  }

  /** Tie a launch's token to its process, or revoke it if none started. */
  holdAgentServerAccess(
    process: Process | null,
    access: AgentServerAccess | undefined,
  ): void {
    if (!access) return;
    if (process) this.agentServerAccessByProcess.set(process.id, access);
    else access.revoke();
  }
}
