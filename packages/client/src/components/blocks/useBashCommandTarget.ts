import { getDisplayBashCommandFromInput } from "@yep-anywhere/shared/transcript/bashCommand";
import { readProjectPathLinkTargets } from "@yep-anywhere/shared/transcript/projectPathLinks";
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { useQuoteableTextSource } from "../../hooks/useQuoteableTextSource";
import {
  clamp,
  getHiddenCommandCount,
  isRecord,
} from "./toolRowPreviewMetrics";

interface CommandPreview {
  text: string;
  hiddenCount: number | null;
}

const COMMAND_PREVIEW_MAX_CHARS_PER_LINE = 220;

function getCommandPreview(
  command: string,
  visibleLineCount: number,
): CommandPreview {
  const maxLines = clamp(Math.round(visibleLineCount), 1, 8);
  const lines = command.replace(/\r\n/g, "\n").split("\n");
  const visibleLines = lines.slice(0, maxLines);
  let hiddenChars = 0;
  const text = visibleLines
    .map((line) => {
      if (line.length <= COMMAND_PREVIEW_MAX_CHARS_PER_LINE) {
        return line;
      }
      hiddenChars += line.length - COMMAND_PREVIEW_MAX_CHARS_PER_LINE;
      return `${line.slice(0, COMMAND_PREVIEW_MAX_CHARS_PER_LINE)}...`;
    })
    .join("\n");
  const hiddenLines = Math.max(0, lines.length - visibleLines.length);

  return {
    text,
    hiddenCount: getHiddenCommandCount({ hiddenChars, hiddenLines }),
  };
}

export type BashCommandTarget = ReturnType<typeof useBashCommandTarget>;

/**
 * The shell command a row's header stands for: its clipped preview, whether
 * the header shows the command or its description, and the quote source for
 * whichever command text is visible.
 */
export function useBashCommandTarget({
  toolInput,
  isBashTool,
  hasNoOutputResult,
  previewLineCount,
  bashCommandExpanded,
  setBashCommandExpanded,
}: {
  toolInput: unknown;
  isBashTool: boolean;
  hasNoOutputResult: boolean;
  previewLineCount: number;
  bashCommandExpanded: boolean;
  setBashCommandExpanded: Dispatch<SetStateAction<boolean>>;
}) {
  const headerCommand = isBashTool
    ? getDisplayBashCommandFromInput(toolInput)
    : "";
  const commandProjectPathLinks = readProjectPathLinkTargets(
    isRecord(toolInput) ? toolInput._projectPathLinks : undefined,
  );
  const hasBashDescription =
    isBashTool &&
    isRecord(toolInput) &&
    typeof toolInput.description === "string" &&
    toolInput.description.trim().length > 0;
  const showBashCommandTarget =
    isBashTool && !hasBashDescription && headerCommand.length > 0;
  const bashCommandPreview = useMemo(
    () => getCommandPreview(headerCommand, previewLineCount),
    [headerCommand, previewLineCount],
  );
  const commandHasHiddenPreviewContent =
    !bashCommandExpanded &&
    bashCommandPreview.hiddenCount !== null &&
    bashCommandPreview.hiddenCount > 0;
  const bashCommandQuoteRef = useQuoteableTextSource<HTMLSpanElement>(
    showBashCommandTarget
      ? !hasNoOutputResult && bashCommandExpanded
        ? headerCommand
        : bashCommandPreview.text
      : "",
  );

  const previousHeaderCommandRef = useRef(headerCommand);
  useEffect(() => {
    if (previousHeaderCommandRef.current === headerCommand) return;
    previousHeaderCommandRef.current = headerCommand;
    setBashCommandExpanded(false);
  }, [headerCommand, setBashCommandExpanded]);

  return {
    headerCommand,
    commandProjectPathLinks,
    hasBashDescription,
    showBashCommandTarget,
    bashCommandPreview,
    commandHasHiddenPreviewContent,
    bashCommandQuoteRef,
    bashCommandExpanded,
    setBashCommandExpanded,
  };
}
