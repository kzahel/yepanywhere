import type {
  ToolCallItem,
  ToolResultData,
} from "@yep-anywhere/shared/transcript/items";
import { useQuoteableTextSource } from "../../hooks/useQuoteableTextSource";
import { parseToolOutputNotice } from "../../lib/toolOutputNotice";
import codeStyles from "../renderers/CodeOutput.module.css";
import type { PreparedToolDisplay } from "../renderers/tools/defineTool";
import type { RenderContext } from "../renderers/types";
import { ToolOutputNotice } from "../ToolOutputNotice";
import { ButtonBase } from "../ui/Button";
import styles from "./ToolCallRow.module.css";

export function ToolRowCollapseStrip({
  onCollapse,
  ariaLabel = "Collapse expanded tool row",
}: {
  onCollapse: () => void;
  ariaLabel?: string;
}) {
  return (
    <ButtonBase
      className={styles.toolRowCollapseStrip}
      data-tool-row-collapse-strip
      onClick={(event) => {
        event.stopPropagation();
        onCollapse();
      }}
      aria-label={ariaLabel}
      title={ariaLabel}
    />
  );
}

/** The body an expandable row opens: command, tool use or tool result. */
export function ToolRowExpandedBody({
  status,
  toolResult,
  prepared,
  context,
  noOutputCommand,
}: {
  status: ToolCallItem["status"];
  toolResult: ToolResultData | undefined;
  prepared: PreparedToolDisplay;
  context: RenderContext;
  /** The command of a Bash call that finished without output. */
  noOutputCommand: string | undefined;
}) {
  return noOutputCommand !== undefined ? (
    <BashNoOutputExpanded command={noOutputCommand} />
  ) : status !== "error" && (status !== "complete" || !toolResult) ? (
    <ToolUseExpanded prepared={prepared} context={context} />
  ) : (
    <ToolResultExpanded
      prepared={prepared}
      toolResult={toolResult}
      context={context}
    />
  );
}

function BashNoOutputExpanded({ command }: { command: string }) {
  const commandRef = useQuoteableTextSource<HTMLPreElement>(command);

  if (!command.trim()) {
    return null;
  }

  return (
    <pre
      ref={commandRef}
      className={codeStyles.codeBlock}
      data-code-block
      data-bash-no-output-command
    >
      <code>{command}</code>
    </pre>
  );
}

function ToolUseExpanded({
  prepared,
  context,
}: {
  prepared: PreparedToolDisplay;
  context: RenderContext;
}) {
  return (
    <div className={styles.toolUseExpanded} data-tool-use-expanded>
      {prepared.renderToolUse(context)}
    </div>
  );
}

export function getToolOutputNotice(result?: ToolResultData) {
  if (!result || result.isError || result.media?.length) return undefined;
  return parseToolOutputNotice(result.content);
}

export function ToolResultExpanded({
  prepared,
  toolResult,
  context,
}: {
  prepared: PreparedToolDisplay;
  toolResult: ToolResultData | undefined;
  context: RenderContext;
}) {
  if (!toolResult)
    return (
      <div className={styles.toolNoResult} data-tool-no-result>
        No result data
      </div>
    );
  const notice = getToolOutputNotice(toolResult);
  return (
    <div className={styles.toolResultExpanded} data-tool-result-expanded>
      {notice ? (
        <ToolOutputNotice notice={notice} expanded />
      ) : (
        prepared.renderToolResult(context)
      )}
    </div>
  );
}
