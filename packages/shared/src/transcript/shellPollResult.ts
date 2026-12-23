import { z } from "zod";
import { decodeCodeModeOutput } from "../code-mode-output.js";
import {
  getCommandResultMeta,
  parseShellToolOutput,
  type ParsedShellToolOutput,
  shellResultText,
} from "./shellToolOutput.js";

const optionalText = z.string().optional();
const optionalNumber = z.number().optional();

export const TextResultBlocksSchema = z
  .array(
    z.object({
      type: z.enum(["input_text", "output_text", "text"]),
      text: z.string(),
    }),
  )
  .min(1);

/**
 * What a poll's row reads of its result. Other fields, `stderr` among them, are
 * not shown, so nothing may be measured from them either.
 */
export const ShellPollResultSchema = z.union([
  z.string(),
  TextResultBlocksSchema,
  z.object({
    content: optionalText,
    stdout: optionalText,
    output: optionalText,
    exitCode: optionalNumber,
    exit_code: optionalNumber,
    durationSeconds: optionalNumber,
    wall_time_seconds: optionalNumber,
  }),
]);

export interface ShellPollReading {
  /** Nonzero exits of the commands a script ran, in output order. */
  failedExitCodes: number[];
  /** Set when a script reported its own status and nothing else. */
  scriptStatus?: string;
  text: string;
  parsed: ParsedShellToolOutput;
  exitCode?: number;
}

/** Read a poll result that `ShellPollResultSchema` accepted. */
export function readShellPoll(
  result: unknown,
  isError = false,
): ShellPollReading {
  const parts = decodeCodeModeOutput(result)?.parts;
  const text = shellResultText(result);
  const parsed = parseShellToolOutput(text, {
    bareExitCodeIsEnvelope: isError,
  });
  return {
    failedExitCodes: (parts ?? []).flatMap((part) =>
      part.kind === "command-output" && part.exitCode ? [part.exitCode] : [],
    ),
    scriptStatus: parts?.every((part) => part.kind === "script-status")
      ? (parts[0]?.text ?? "")
      : undefined,
    text,
    parsed,
    exitCode: getCommandResultMeta(result).exitCode ?? parsed.exitCode,
  };
}
