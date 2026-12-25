import { type PointerEvent, useCallback } from "react";
import { formatCommandDuration } from "@yep-anywhere/shared/transcript/shellToolOutput";
import {
  setElementTextTooltip,
  type TooltipMode,
} from "../../hooks/useTooltipAppearance";
import {
  getVisibilityAwareTooltipText,
  isElementFullyScrollVisible,
} from "../../lib/tooltipVisibility";
import { getOutputTailTooltip } from "../renderers/tools/outputPreview";
import {
  type CommandElapsedParams,
  computeCommandElapsed,
  computeCommandElapsedTitle,
} from "./commandElapsed";
import { getBashResultOutputForRichPreview } from "./toolRowPreviewMetrics";

/** The call whose elapsed time a tooltip reads when it is hovered. */
type CommandTiming = Omit<CommandElapsedParams, "nowMs">;

/** Tool label tooltip: a command's elapsed time, else a clipped label. */
export function useToolNameTooltip({
  isBashTool,
  timing,
  tooltipMode,
}: {
  isBashTool: boolean;
  timing: CommandTiming;
  tooltipMode: TooltipMode;
}) {
  const {
    toolInput,
    structuredResult,
    status,
    startTimestampMs,
    resultTimestampMs,
  } = timing;
  return useCallback(
    (event: PointerEvent<HTMLSpanElement>) => {
      const target = event.currentTarget;
      const textEl = target.lastElementChild as HTMLElement | null;
      const tip = isBashTool
        ? computeCommandElapsedTitle({
            toolInput,
            structuredResult,
            status,
            startTimestampMs,
            resultTimestampMs,
            nowMs: Date.now(),
          })
        : textEl && textEl.scrollWidth > textEl.clientWidth
          ? textEl.textContent
          : null;
      setElementTextTooltip(target, tip, tooltipMode);
    },
    [
      isBashTool,
      toolInput,
      structuredResult,
      status,
      startTimestampMs,
      resultTimestampMs,
      tooltipMode,
    ],
  );
}

export type CommandTooltips = ReturnType<typeof useCommandTooltips>;

/** Tooltips for the command in the header and the output preview below it. */
export function useCommandTooltips({
  isBashTool,
  headerCommand,
  commandHasHiddenPreviewContent,
  outputToolPreviewLineCount,
  timing,
  tooltipMode,
}: {
  isBashTool: boolean;
  headerCommand: string;
  commandHasHiddenPreviewContent: boolean;
  outputToolPreviewLineCount: number;
  timing: CommandTiming;
  tooltipMode: TooltipMode;
}) {
  const {
    toolInput,
    structuredResult,
    status,
    startTimestampMs,
    resultTimestampMs,
  } = timing;

  // The command tooltip leads with the elapsed (so-far) time — "[12.5s] cmd"
  // — refreshed on hover so a running command's elapsed stays current.
  const handleCommandTitlePointerEnter = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const commandText =
        event.currentTarget.querySelector<HTMLElement>(
          "[data-tool-summary-command-text]",
        ) ?? event.currentTarget;
      const shouldShowTooltip =
        commandHasHiddenPreviewContent ||
        !isElementFullyScrollVisible(commandText);
      if (!headerCommand || !shouldShowTooltip) {
        setElementTextTooltip(event.currentTarget, null, tooltipMode);
        return;
      }
      const elapsed = computeCommandElapsed({
        toolInput,
        structuredResult,
        status,
        startTimestampMs,
        resultTimestampMs,
        nowMs: Date.now(),
      });
      setElementTextTooltip(
        event.currentTarget,
        elapsed
          ? `[${formatCommandDuration(elapsed.seconds)}] ${headerCommand}`
          : headerCommand,
        tooltipMode,
      );
    },
    [
      headerCommand,
      toolInput,
      structuredResult,
      status,
      startTimestampMs,
      resultTimestampMs,
      commandHasHiddenPreviewContent,
      tooltipMode,
    ],
  );

  // A described command shows the description in the header, so the command
  // itself is only reachable by hover: always offer it (with elapsed), rather
  // than only when the visible text overflows.
  const handleDescribedCommandPointerEnter = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (!headerCommand) {
        setElementTextTooltip(event.currentTarget, null, tooltipMode);
        return;
      }
      const elapsed = computeCommandElapsed({
        toolInput,
        structuredResult,
        status,
        startTimestampMs,
        resultTimestampMs,
        nowMs: Date.now(),
      });
      setElementTextTooltip(
        event.currentTarget,
        elapsed
          ? `[${formatCommandDuration(elapsed.seconds)}] ${headerCommand}`
          : headerCommand,
        tooltipMode,
      );
    },
    [
      headerCommand,
      toolInput,
      structuredResult,
      status,
      startTimestampMs,
      resultTimestampMs,
      tooltipMode,
    ],
  );

  // The visible preview is the first N output lines; hovering it shows the
  // tail in the tooltip — "[Ns] ..." followed by the last N lines.
  const handleOutputPreviewPointerEnter = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!isBashTool) {
        return;
      }
      const output = getBashResultOutputForRichPreview(
        structuredResult,
        status === "error",
      ).trimEnd();
      const elapsed = computeCommandElapsed({
        toolInput,
        structuredResult,
        status,
        startTimestampMs,
        resultTimestampMs,
        nowMs: Date.now(),
      });
      const elapsedPrefix = elapsed
        ? `[${formatCommandDuration(elapsed.seconds)}] `
        : "";
      const tooltip = getOutputTailTooltip(
        output,
        outputToolPreviewLineCount,
        elapsedPrefix,
      );
      const outputSurface = event.currentTarget.querySelector<HTMLElement>(
        "[data-bash-preview-output]",
      );
      const visibilityTarget =
        outputSurface?.querySelector<HTMLElement>(
          "pre, [data-fixed-font-rendered__content]",
        ) ??
        outputSurface ??
        event.currentTarget;
      setElementTextTooltip(
        event.currentTarget,
        getVisibilityAwareTooltipText(
          visibilityTarget,
          `${elapsedPrefix}${output}`,
          tooltip,
        ),
        tooltipMode,
      );
    },
    [
      isBashTool,
      structuredResult,
      outputToolPreviewLineCount,
      toolInput,
      status,
      startTimestampMs,
      resultTimestampMs,
      tooltipMode,
    ],
  );

  return {
    handleCommandTitlePointerEnter,
    handleDescribedCommandPointerEnter,
    handleOutputPreviewPointerEnter,
  };
}
