import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import type { PointerEvent, ReactNode } from "react";
import {
  getTextTooltipAttributes,
  type TooltipMode,
} from "../../hooks/useTooltipAppearance";
import { ProjectPathLinkedText } from "../ProjectPathLinkedText";
import type { PreparedToolDisplay } from "../renderers/tools/defineTool";
import { TimelineDisclosure } from "../TimelineDisclosure";
import toolLabelStyles from "../ToolLabel.module.css";
import { HiddenContentBadge } from "../ui/HiddenContentBadge";
import type { NoOutputBashResult } from "./noOutputBashResult";
import { PendingToolSpinner } from "./PendingToolSpinner";
import styles from "./ToolCallRow.module.css";
import { ToolHeaderCopyButton } from "./ToolHeaderCopyButton";
import type { BashCommandTarget } from "./useBashCommandTarget";
import type { ToolRowDisclosure } from "./useToolRowDisclosure";
import type { CommandTooltips } from "./useToolRowTooltips";

interface ToolRowSummaryProps {
  status: ToolCallItem["status"];
  /** The plain text summary, shown when nothing richer applies. */
  summary: string;
  interactiveSummaryContent: ReactNode;
  showInteractiveSummary: boolean;
  /** Set when the call finished without output; its command cannot expand. */
  noOutputBashResult: NoOutputBashResult | null;
  command: BashCommandTarget;
  tooltips: CommandTooltips;
  tooltipMode: TooltipMode;
}

/** A tool row's header line: disclosure, tool name, summary and result suffix. */
export function ToolRowHeader({
  toolName,
  status,
  prepared,
  summary,
  interactiveSummaryContent,
  showInteractiveSummary,
  noOutputBashResult,
  bashExitCode,
  disclosure,
  command,
  tooltips,
  tooltipMode,
  onToolNamePointerEnter,
}: ToolRowSummaryProps & {
  toolName: string;
  prepared: PreparedToolDisplay;
  bashExitCode: number | undefined;
  disclosure: ToolRowDisclosure;
  onToolNamePointerEnter: (event: PointerEvent<HTMLSpanElement>) => void;
}) {
  const {
    isNonExpandable,
    showDotBtn,
    dotState,
    handleDotClick,
    headerHandlers,
  } = disclosure;
  const {
    headerCommand,
    showBashCommandTarget,
    bashCommandExpanded,
    bashCommandPreview,
  } = command;
  const showBashExitCode = bashExitCode !== undefined && bashExitCode !== 0;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: interactive header has role, tabIndex, and keyboard handlers when enabled
    <div
      className={[
        styles.toolRowHeader,
        isNonExpandable ? `${styles["non-expandable"]}` : "",
        showBashCommandTarget ? `${styles["has-command-preview"]}` : "",
        noOutputBashResult || showBashExitCode
          ? `${styles["has-result-suffix"]}`
          : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-tool-row-header
      data-non-expandable={isNonExpandable || undefined}
      data-has-command-preview={showBashCommandTarget || undefined}
      data-has-result-suffix={
        noOutputBashResult || showBashExitCode || undefined
      }
      onClick={headerHandlers?.onClick}
      onKeyDown={headerHandlers?.onKeyDown}
      role={headerHandlers ? "button" : "presentation"}
      tabIndex={headerHandlers ? 0 : undefined}
    >
      {!showDotBtn && (
        <PendingToolSpinner toolName={toolName} status={status} />
      )}
      {status === "aborted" && (
        <span
          className={styles.toolAbortedIcon}
          data-tool-aborted-icon
          role="img"
          aria-label="Interrupted"
        >
          ⨯
        </span>
      )}
      {status === "incomplete" && (
        <span
          className={styles.toolIncompleteIcon}
          data-tool-incomplete-icon
          role="img"
          aria-label="Result unavailable"
        >
          ?
        </span>
      )}

      <span
        className={toolLabelStyles.toolName}
        data-tool-name
        onPointerEnter={onToolNamePointerEnter}
      >
        <span className={styles.disclosureAnchor}>
          {showDotBtn && (
            <TimelineDisclosure
              inline
              onClick={handleDotClick}
              label={dotState.label}
              expanded={dotState.expanded}
              status={status}
            />
          )}
        </span>
        <span className={toolLabelStyles.toolNameText}>
          {prepared.getDisplayName()}
        </span>
      </span>

      <ToolRowSummary
        status={status}
        summary={summary}
        interactiveSummaryContent={interactiveSummaryContent}
        showInteractiveSummary={showInteractiveSummary}
        isOutlineSummary={disclosure.hasSummaryDotToggle}
        noOutputBashResult={noOutputBashResult}
        command={command}
        tooltips={tooltips}
        tooltipMode={tooltipMode}
      />

      {noOutputBashResult && (
        <span className={styles.toolResultSuffix} data-tool-result-suffix>
          (no output)
        </span>
      )}
      {showBashExitCode && (
        <span
          className={`${styles.toolResultSuffix} ${styles.toolResultSuffixRc}`}
          data-tool-result-suffix
          data-tool-result-suffix-rc
        >
          rc={bashExitCode}
        </span>
      )}

      {headerCommand && (
        <ToolHeaderCopyButton text={headerCommand} label="Copy command" />
      )}

      {showBashCommandTarget &&
        !bashCommandExpanded &&
        bashCommandPreview.hiddenCount && (
          <HiddenContentBadge
            className={styles.toolSummaryCommandMore}
            data-tool-summary-command-more
            count={bashCommandPreview.hiddenCount}
            tooltip={headerCommand}
          />
        )}
    </div>
  );
}

/**
 * One component for every summary shape, so a row whose summary changes shape
 * while it streams keeps the same element.
 */
function ToolRowSummary({
  status,
  summary,
  interactiveSummaryContent,
  showInteractiveSummary,
  isOutlineSummary,
  noOutputBashResult,
  command,
  tooltips,
  tooltipMode,
}: ToolRowSummaryProps & { isOutlineSummary: boolean }) {
  const {
    headerCommand,
    commandProjectPathLinks,
    hasBashDescription,
    showBashCommandTarget,
    bashCommandPreview,
    commandHasHiddenPreviewContent,
    bashCommandQuoteRef,
    bashCommandExpanded,
    setBashCommandExpanded,
  } = command;

  return showInteractiveSummary ? (
    <span
      className={`${styles.toolSummary} ${styles["interactive-summary"]}${isOutlineSummary ? ` ${styles["outline-summary"]}` : ""}`}
      data-tool-summary
      data-interactive-summary
      data-outline-summary={isOutlineSummary || undefined}
    >
      {interactiveSummaryContent}
    </span>
  ) : showBashCommandTarget && noOutputBashResult ? (
    <span
      className={`${styles.toolSummary} ${styles.toolSummaryCommand}`}
      data-tool-summary
      data-tool-summary-command
      {...getTextTooltipAttributes(
        commandHasHiddenPreviewContent ? headerCommand : null,
        tooltipMode,
      )}
      onPointerEnter={tooltips.handleCommandTitlePointerEnter}
    >
      <span
        ref={bashCommandQuoteRef}
        className={styles.toolSummaryCommandText}
        data-tool-summary-command-text
      >
        <ProjectPathLinkedText
          text={bashCommandPreview.text}
          links={commandProjectPathLinks}
        />
      </span>
    </span>
  ) : showBashCommandTarget ? (
    // A native button cannot contain the file anchors that may appear in
    // the command. This delegated target preserves both interactions.
    <span
      className={[
        styles.toolSummary,
        styles.toolSummaryCommand,
        bashCommandExpanded ? styles.expandedCommand : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-tool-summary
      data-tool-summary-command
      {...getTextTooltipAttributes(
        commandHasHiddenPreviewContent ? headerCommand : null,
        tooltipMode,
      )}
      onPointerEnter={tooltips.handleCommandTitlePointerEnter}
      aria-label={
        bashCommandExpanded ? "Collapse command" : "Show full command"
      }
      aria-expanded={bashCommandExpanded}
      onClick={(event) => {
        if ((event.target as Element | null)?.closest?.("a,button")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setBashCommandExpanded((current) => !current);
      }}
      onKeyDown={(event) => {
        if (
          event.target === event.currentTarget &&
          (event.key === "Enter" || event.key === " ")
        ) {
          event.preventDefault();
          event.stopPropagation();
          setBashCommandExpanded((current) => !current);
        }
      }}
      role="button"
      tabIndex={0}
    >
      <span
        ref={bashCommandQuoteRef}
        className={styles.toolSummaryCommandText}
        data-tool-summary-command-text
      >
        <ProjectPathLinkedText
          text={bashCommandExpanded ? headerCommand : bashCommandPreview.text}
          links={commandProjectPathLinks}
        />
      </span>
    </span>
  ) : (
    <span
      className={styles.toolSummary}
      data-tool-summary
      {...(hasBashDescription && headerCommand
        ? getTextTooltipAttributes(headerCommand, tooltipMode)
        : {})}
      onPointerEnter={
        hasBashDescription && headerCommand
          ? tooltips.handleDescribedCommandPointerEnter
          : undefined
      }
    >
      {summary}
      {status === "aborted" && (
        <span className={styles.toolAbortedLabel} data-tool-aborted-label>
          {" "}
          (interrupted)
        </span>
      )}
      {status === "incomplete" && (
        <span className={styles.toolIncompleteLabel} data-tool-incomplete-label>
          {" "}
          (result unavailable)
        </span>
      )}
    </span>
  );
}
