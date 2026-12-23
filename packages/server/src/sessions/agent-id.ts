import { isYaSessionId } from "@yep-anywhere/shared";

/**
 * Whether a value may name a provider child session. Readers build file names
 * from it, so it must be one path segment, by the same rule as a session id.
 */
export function isAgentId(value: string): boolean {
  return isYaSessionId(value) && value !== "." && value !== "..";
}
