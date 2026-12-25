import type { PermissionRules } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { ToolApprovalResult } from "../sdk/types.js";

/**
 * Convert a simple glob pattern (with * wildcards) to a RegExp.
 * Only supports * as wildcard (matches any characters).
 */
function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\*/g, ".*");
  return new RegExp(`^${pattern}$`);
}

/**
 * Check if a tool invocation matches a permission pattern like "Bash(curl *)".
 * Returns true if the pattern matches the tool name and input.
 */
function matchesPermissionPattern(
  pattern: string,
  toolName: string,
  input: unknown,
): boolean {
  // Parse "ToolName(glob)" pattern
  const match = pattern.match(/^([\w.:-]+)\((.+)\)$/);
  if (!match) return false;
  const patternTool = match[1];
  const glob = match[2];
  if (!patternTool || !glob || patternTool !== toolName) return false;

  // Extract the string to match against from the tool input
  let commandStr = "";
  if (toolName === "Bash") {
    commandStr = (input as { command?: string })?.command ?? "";
  } else {
    // For non-Bash tools, match against JSON-stringified input
    commandStr = typeof input === "string" ? input : JSON.stringify(input);
  }

  return globToRegex(glob).test(commandStr);
}

/**
 * Check permission rules (deny/allow patterns) against a tool invocation.
 * Returns a ToolApprovalResult if a rule matches, or undefined to fall through.
 * Evaluation order: deny first, then allow.
 */
export function checkPermissionRules(
  permissions: PermissionRules | undefined,
  toolName: string,
  input: unknown,
): ToolApprovalResult | undefined {
  if (!permissions) return undefined;

  // Check deny rules first
  if (permissions.deny) {
    for (const pattern of permissions.deny) {
      if (matchesPermissionPattern(pattern, toolName, input)) {
        const command =
          toolName === "Bash"
            ? ((input as { command?: string })?.command ?? "")
            : "";
        getLogger().warn(
          `[permissions] Denied ${toolName}: "${command}" matched deny pattern "${pattern}"`,
        );
        return {
          behavior: "deny",
          message: `Blocked by permission rule: ${pattern}`,
        };
      }
    }
  }

  // Check allow rules
  if (permissions.allow) {
    for (const pattern of permissions.allow) {
      if (matchesPermissionPattern(pattern, toolName, input)) {
        return { behavior: "allow" };
      }
    }
  }

  return undefined;
}
