import type { ChildProcess } from "node:child_process";
import type {
  OpenCodeSSEEvent,
  OpenCodeSessionStatus,
  OpenCodeSessionStatusEvent,
} from "@yep-anywhere/shared";

export interface OpenCodeRuntimeState {
  baseUrl: string;
  /** Spawn-only local server credential; never metadata or public session facts. */
  authorization?: string;
  cwd: string;
  opencodeSessionId: string;
  serverProcess: ChildProcess;
  lastRawProviderEventAt: Date | null;
  lastRawProviderEventSource: string | null;
  lastSessionStatus: OpenCodeSessionStatus | null;
  lastSessionStatusAt: Date | null;
}

export function updateOpenCodeRuntimeEvent(
  runtime: OpenCodeRuntimeState,
  event: OpenCodeSSEEvent,
): void {
  const now = new Date();
  runtime.lastRawProviderEventAt = now;
  runtime.lastRawProviderEventSource = `opencode:sse:${event.type}`;

  if (event.type === "session.status") {
    const statusEvent = event as OpenCodeSessionStatusEvent;
    runtime.lastSessionStatus = statusEvent.properties.status;
    runtime.lastSessionStatusAt = now;
  } else if (event.type === "session.idle") {
    runtime.lastSessionStatus = { type: "idle" };
    runtime.lastSessionStatusAt = now;
  }
}

export function parseSessionStatus(
  value: unknown,
): OpenCodeSessionStatus | null {
  if (!value || typeof value !== "object" || !("type" in value)) {
    return null;
  }

  const status = value as {
    type?: unknown;
    attempt?: unknown;
    message?: unknown;
    next?: unknown;
  };
  if (status.type === "busy" || status.type === "idle") {
    return { type: status.type };
  }
  if (status.type === "retry") {
    return {
      type: "retry",
      attempt: typeof status.attempt === "number" ? status.attempt : 0,
      message:
        typeof status.message === "string"
          ? status.message
          : "retrying request",
      next: typeof status.next === "number" ? status.next : 0,
    };
  }
  return null;
}
