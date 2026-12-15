import { parseShellToolOutput } from "@yep-anywhere/shared/transcript/shellToolOutput";
import { isRecord } from "./toolRowPreviewMetrics";

/** Exit code from a Bash-like result: structured field, then parsed text. */
export function getBashExitCode(
  result: unknown,
  fallbackContent?: string,
  bareExitCodeIsEnvelope = false,
): number | undefined {
  if (typeof result === "string") {
    return parseShellToolOutput(result, { bareExitCodeIsEnvelope }).exitCode;
  }

  if (isRecord(result)) {
    const direct = getNumberField(result, [
      "exitCode",
      "exit_code",
      "returnCode",
      "return_code",
      "rc",
    ]);
    if (direct !== undefined) {
      return direct;
    }
    if (typeof result.content === "string") {
      const parsed = parseShellToolOutput(result.content, {
        bareExitCodeIsEnvelope,
      }).exitCode;
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }

  return fallbackContent
    ? parseShellToolOutput(fallbackContent, { bareExitCodeIsEnvelope }).exitCode
    : undefined;
}

function getNumberField(
  record: Record<string, unknown>,
  fieldNames: string[],
): number | undefined {
  for (const fieldName of fieldNames) {
    const value = record[fieldName];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
      return Number.parseInt(value, 10);
    }
  }
  return undefined;
}
