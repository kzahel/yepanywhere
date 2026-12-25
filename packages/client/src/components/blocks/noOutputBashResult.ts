import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { getBashExitCode } from "./bashExitCode";
import {
  getBashResultOutputForRichPreview,
  isBashLikeToolName,
  isRecord,
} from "./toolRowPreviewMetrics";

export interface NoOutputBashResult {
  exitCode?: number;
}

export function shouldSuppressBashCollapsedPreview(
  toolName: string,
  input: unknown,
  result: unknown,
  status?: ToolCallItem["status"],
  hasNoOutputBashResult = false,
): boolean {
  if (!isBashLikeToolName(toolName)) {
    return false;
  }

  if (status === "pending") {
    return !hasBashPreviewResult(input);
  }

  return result === undefined || hasNoOutputBashResult;
}

export function getNoOutputBashResult(
  toolName: string,
  result: unknown,
  fallbackContent?: string,
  status?: ToolCallItem["status"],
): NoOutputBashResult | null {
  if (
    !isBashLikeToolName(toolName) ||
    (status !== "complete" && status !== "error")
  ) {
    return null;
  }
  if (result === undefined) {
    return null;
  }
  const bareExitCodeIsEnvelope = status === "error";
  if (
    getBashResultOutputForRichPreview(result, bareExitCodeIsEnvelope).trim()
      .length > 0
  ) {
    return null;
  }
  if (!isRecord(result)) {
    return {
      exitCode: getBashExitCode(
        result,
        fallbackContent,
        bareExitCodeIsEnvelope,
      ),
    };
  }
  if (result.interrupted === true || result.backgroundTaskId !== undefined) {
    return null;
  }
  return {
    exitCode: getBashExitCode(result, fallbackContent, bareExitCodeIsEnvelope),
  };
}

function hasBashPreviewResult(input: unknown): boolean {
  return isRecord(input) && input._previewResult !== undefined;
}
