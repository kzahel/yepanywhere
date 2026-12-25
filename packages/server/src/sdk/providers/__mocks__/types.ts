import type { SDKMessage } from "../../types.js";

/**
 * A scenario defines a sequence of messages to emit.
 * Used to simulate provider behavior in tests.
 */
export interface MockScenario {
  /** Messages to emit in sequence */
  messages: SDKMessage[];
  /** Delay between messages in ms (default: 10) */
  delayMs?: number;
  /** Session ID to use (optional - some messages may include their own) */
  sessionId?: string;
}
