import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { toolRegistry } from "../renderers/tools";
import { Spinner } from "../ui/Spinner";

/**
 * The ring before a running call that has no disclosure to carry it. A call
 * that is one line from start to end has its pulsing timeline dot instead, so
 * its label stays in line with its finished neighbours.
 */
export function PendingToolSpinner({
  toolName,
  status,
}: {
  toolName: string;
  status: ToolCallItem["status"];
}) {
  const isLine =
    toolRegistry.summarizesPendingCall(toolName) &&
    toolRegistry.metadata(toolName).tool !== "Edit";
  return status === "pending" && !isLine ? (
    <Spinner size="small" label="Running" />
  ) : null;
}
