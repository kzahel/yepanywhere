import type { ToolCallItem } from "./items.js";

/** The effective error flag: a result's own flag when the provider set one,
 * otherwise the call's status. `pending`, `incomplete` and `aborted` are not
 * failures. `topics/rich-text-rendering.md` names this the one interpretation.
 */
export function effectiveToolError(record: {
  status: ToolCallItem["status"];
  isError?: boolean;
}): boolean {
  return record.isError ?? record.status === "error";
}

/** The same flag for a transcript invocation, which carries the result flag on
 * the result rather than beside the status. */
export function effectiveInvocationError(
  item: Pick<ToolCallItem, "status" | "toolResult">,
): boolean {
  return effectiveToolError({
    status: item.status,
    isError: item.toolResult?.isError,
  });
}
