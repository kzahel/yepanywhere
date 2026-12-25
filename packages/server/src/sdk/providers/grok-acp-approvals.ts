import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import type { getLogger } from "../../logging/logger.js";
import type { PermissionMode, ToolApprovalResult } from "../types.js";
import type { StartSessionOptions } from "./types.js";

/**
 * Handle a Grok ACP permission request.
 */
export async function handlePermissionRequest(
  request: RequestPermissionRequest,
  options: StartSessionOptions,
  signal: AbortSignal,
  log: ReturnType<typeof getLogger>,
): Promise<RequestPermissionResponse> {
  const { onToolApproval, permissionMode } = options;
  const toolCall = request.toolCall;
  const kind = toolCall.kind ?? "other";

  if (shouldAutoApprove(kind, permissionMode)) {
    log.debug(
      { kind, permissionMode },
      "Auto-approving Grok ACP permission request",
    );
    const allowOnceOption = request.options.find(
      (o) => o.kind === "allow_once",
    );
    return {
      outcome: {
        outcome: "selected",
        optionId: allowOnceOption?.optionId ?? "proceed_once",
      },
    };
  }

  if (!onToolApproval) {
    log.warn(
      { kind, permissionMode },
      "No Grok approval callback available; cancelling permission request",
    );
    return { outcome: { outcome: "cancelled" } };
  }

  const toolName = mapKindToToolName(kind, toolCall.title ?? undefined);

  const toolInput = {
    kind,
    title: toolCall.title,
    locations: toolCall.locations,
    content: toolCall.content,
    rawInput: toolCall.rawInput,
  };

  log.debug(
    { toolName, toolInput },
    "Requesting user approval for Grok ACP permission",
  );

  const result = await onToolApproval(toolName, toolInput, { signal });

  return convertApprovalResultToACPResponse(result, request);
}

function shouldAutoApprove(
  kind: ToolKind | null | undefined,
  permissionMode?: PermissionMode,
): boolean {
  switch (permissionMode) {
    case "bypassPermissions":
      return true;
    case "acceptEdits":
      return kind === "edit" || kind === "read" || kind === "search";
    case "plan":
      return kind === "read" || kind === "search" || kind === "fetch";
    default:
      return false;
  }
}

function mapKindToToolName(
  kind: ToolKind | null | undefined,
  title?: string,
): string {
  switch (kind) {
    case "edit":
      return "Write";
    case "delete":
      return "Delete";
    case "move":
      return "Move";
    case "execute":
      return "Bash";
    case "read":
      return "Read";
    case "search":
      return "Search";
    case "fetch":
      return "WebFetch";
    case "think":
      return "Think";
    case "switch_mode":
      return "SwitchMode";
    default:
      return title ?? "GrokTool";
  }
}

function convertApprovalResultToACPResponse(
  result: ToolApprovalResult,
  request: RequestPermissionRequest,
): RequestPermissionResponse {
  if (result.behavior === "allow") {
    const allowOnceOption = request.options.find(
      (o) => o.kind === "allow_once",
    );
    const allowAlwaysOption = request.options.find(
      (o) => o.kind === "allow_always",
    );
    const selectedOption = allowOnceOption ?? allowAlwaysOption;

    if (selectedOption) {
      return {
        outcome: {
          outcome: "selected",
          optionId: selectedOption.optionId,
        },
      };
    }
    return {
      outcome: {
        outcome: "selected",
        optionId: "proceed_once",
      },
    };
  }
  return { outcome: { outcome: "cancelled" } };
}
