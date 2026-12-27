import {
  agentApiBootstrapInstructions,
  agentApiCommandInstructions,
} from "../../packages/shared/src/agent-api-bootstrap.js";
import { apiHelp } from "../../packages/server/src/core-api/contracts.js";

export type Variant = "minimal" | "help" | "inline" | "cli";
export function bootstrap(
  variant: Variant,
  windows = process.platform === "win32",
  _management = false,
  _peerAccess = false,
) {
  if (variant === "cli") return agentApiCommandInstructions(windows);
  const actual = agentApiBootstrapInstructions(windows);
  if (variant === "minimal")
    return `${actual.split("\n").slice(0, 3).join("\n")}\nUse the same connection for GET /v0/schema to discover operations.`;
  return variant === "inline" ? `${actual}\n\n${apiHelp()}` : actual;
}
