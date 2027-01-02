import { join } from "node:path";

/**
 * The same-user socket a command uses to ask for a window. It can only ask:
 * nothing here accepts a code, returns one, or changes a setting.
 */
export function waitSocketPath(dataDir: string): string {
  return join(dataDir, "timed-access.sock");
}

/**
 * Set for the commands the server itself runs to open or check an access. An
 * ssh they start reads the same ssh_config, and would wait for its own result.
 */
export const ACCESS_COMMAND_VARIABLE = "YEP_ACCESS_COMMAND";

export const MAX_WAIT_REQUEST_BYTES = 1024;

export interface WaitRequest {
  version: 1;
  access: string;
  sessionId?: string;
}

/** One JSON line each: optionally `waiting`, then exactly one outcome. */
export type WaitReply =
  | { state: "waiting" }
  | { state: "open"; expiresAt: number | null }
  | { state: "declined" }
  | { state: "unavailable" };

export function parseWaitRequest(line: string): WaitRequest | null {
  try {
    const value = JSON.parse(line) as Partial<WaitRequest> | null;
    if (value?.version !== 1 || typeof value.access !== "string") return null;
    const { sessionId } = value;
    return {
      version: 1,
      access: value.access,
      ...(typeof sessionId === "string" && /^[\w.:-]{1,128}$/.test(sessionId)
        ? { sessionId }
        : {}),
    };
  } catch {
    return null;
  }
}
