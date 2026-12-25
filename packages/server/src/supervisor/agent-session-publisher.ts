import type { SessionClientView } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { ProcessIdentity } from "./process-lifecycle-state.js";

export interface AgentSessionPublisherOptions {
  /** Replace the per-client views the optional owning-session projection serves. */
  publishAgentSessionViewsFn?: (
    views: readonly SessionClientView[],
  ) => void | Promise<void>;
  /**
   * Publish the provider's real session id to environment bridges that affect
   * future tool shells spawned by the provider child process.
   */
  publishAgentctlSessionIdFn?: (sessionId: string) => void | Promise<void>;
}

/** Tells the agent inside one session about that session; never fails it. */
export class AgentSessionPublisher {
  constructor(
    private readonly identity: ProcessIdentity,
    private readonly options: AgentSessionPublisherOptions,
  ) {}

  /**
   * Hand the session's current client views to the provider owner. A failed
   * hand-off leaves the agent the previous views until the next publication.
   */
  publishViews(views: readonly SessionClientView[]): void {
    if (!this.options.publishAgentSessionViewsFn) return;
    const fail = (error: unknown) =>
      getLogger().debug(
        {
          event: "agent_session_views_publish_failed",
          sessionId: this.identity.sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Agent session view publication failed",
      );
    try {
      void Promise.resolve(
        this.options.publishAgentSessionViewsFn(views),
      ).catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  publishSessionId(sessionId: string): void {
    if (!this.options.publishAgentctlSessionIdFn) return;

    try {
      const result = this.options.publishAgentctlSessionIdFn(sessionId);
      if (result && typeof result.then === "function") {
        result.catch((error) => {
          this.logSessionIdPublishError(sessionId, error);
        });
      }
    } catch (error) {
      this.logSessionIdPublishError(sessionId, error);
    }
  }

  private logSessionIdPublishError(sessionId: string, error: unknown): void {
    getLogger().warn(
      {
        event: "agentctl_session_id_publish_error",
        sessionId,
        processId: this.identity.id,
        projectId: this.identity.projectId,
        provider: this.identity.provider,
        error: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      },
      "Provider failed to publish AGENTCTL_SESSION_ID",
    );
  }
}
