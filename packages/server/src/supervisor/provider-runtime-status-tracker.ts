import type { ProviderName, ProviderRuntimeStatus } from "@yep-anywhere/shared";
import type { SDKMessage } from "../sdk/types.js";
import type { ProcessLifecycleState } from "./process-lifecycle-state.js";
import {
  buildAntigravityTerminalStatus,
  buildClaudeApiRetryStatus,
  buildClaudeApiTerminalStatus,
  buildClaudeGatewayCompactionQuotaStatus,
  buildCodexRetryStatus,
  buildCodexTerminalStatus,
  isClaudeSdkApiRetryMessage,
  isProviderRuntimeProgressMessage,
  providerRuntimeStatusesEqual,
} from "./provider-runtime-status.js";

/** Follows one provider's retry and failure status through its messages. */
export class ProviderRuntimeStatusTracker {
  constructor(
    private readonly provider: ProviderName,
    private readonly lifecycle: Pick<ProcessLifecycleState, "emit">,
    private status: ProviderRuntimeStatus,
  ) {}

  get current(): ProviderRuntimeStatus {
    return this.status;
  }

  observe(message: SDKMessage, receivedAt: Date): void {
    if (isClaudeSdkApiRetryMessage(this.provider, message)) {
      this.set(
        buildClaudeApiRetryStatus(
          this.provider,
          this.status,
          message,
          receivedAt,
        ),
      );
      return;
    }

    const claudeCompactionQuotaStatus = buildClaudeGatewayCompactionQuotaStatus(
      this.provider,
      message,
      receivedAt,
    );
    if (claudeCompactionQuotaStatus) {
      this.set(claudeCompactionQuotaStatus);
      return;
    }

    const claudeTerminalStatus = buildClaudeApiTerminalStatus(
      this.provider,
      message,
      receivedAt,
    );
    if (claudeTerminalStatus) {
      this.set(claudeTerminalStatus);
      return;
    }

    const codexRetryStatus = buildCodexRetryStatus(
      this.provider,
      this.status,
      message,
      receivedAt,
    );
    if (codexRetryStatus) {
      this.set(codexRetryStatus);
      return;
    }

    const terminalStatus = buildCodexTerminalStatus(
      this.provider,
      message,
      receivedAt,
    );
    if (terminalStatus) {
      this.set(terminalStatus);
      return;
    }

    const antigravityTerminalStatus = buildAntigravityTerminalStatus(
      this.provider,
      message,
      receivedAt,
    );
    if (antigravityTerminalStatus) {
      this.set(antigravityTerminalStatus);
      return;
    }

    if (message.type === "user") {
      this.clear();
      return;
    }

    if (
      isProviderRuntimeProgressMessage(message) &&
      this.status?.kind === "retrying"
    ) {
      this.clear();
    }
  }

  private set(status: ProviderRuntimeStatus): void {
    if (providerRuntimeStatusesEqual(this.status, status)) {
      return;
    }
    this.status = status;
    this.lifecycle.emit({ type: "provider-runtime-status-change", status });
  }

  private clear(): void {
    this.set(null);
  }

  clearRetrying(): void {
    if (this.status?.kind === "retrying") {
      this.clear();
    }
  }
}
