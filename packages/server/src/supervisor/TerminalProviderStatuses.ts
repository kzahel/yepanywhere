import { createLruMap, refreshLruMap } from "../lib/lruCollections.js";
import type { ProviderRuntimeStatus } from "@yep-anywhere/shared";

/** Maximum terminal provider incidents retained until the YA server restarts. */
const MAX_TERMINAL_PROVIDER_STATUSES = 256;

type TerminalStatus = Extract<
  Exclude<ProviderRuntimeStatus, null>,
  { kind: "terminal" }
>;

/** Each session's last terminal provider incident, kept after its process. */
export class TerminalProviderStatuses {
  private readonly terminalProviderStatuses = createLruMap<
    string,
    TerminalStatus
  >();

  get(sessionId: string): TerminalStatus | undefined {
    return this.terminalProviderStatuses.get(sessionId);
  }

  /** Whether the session had an incident to clear. */
  clear(sessionId: string): boolean {
    return this.terminalProviderStatuses.delete(sessionId);
  }

  retain(sessionId: string, status: TerminalStatus): void {
    refreshLruMap(this.terminalProviderStatuses, sessionId, status);
    while (
      this.terminalProviderStatuses.size > MAX_TERMINAL_PROVIDER_STATUSES
    ) {
      const oldestSessionId = this.terminalProviderStatuses.keys().next().value;
      if (typeof oldestSessionId !== "string") break;
      this.terminalProviderStatuses.delete(oldestSessionId);
    }
  }
}
