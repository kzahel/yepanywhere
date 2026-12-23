import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { displayModelId } from "@yep-anywhere/shared";
import { formatCommandDuration } from "@yep-anywhere/shared/transcript/shellToolOutput";
import { type ReactNode, useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { useRememberedDisclosureState } from "../../../contexts/RememberedDisclosureStateContext";
import { useSessionMetadata } from "../../../contexts/SessionMetadataContext";
import { useLaunchedChild } from "../../../contexts/SubagentLaunchContext";
import { useRemoteBasePath } from "../../../hooks/useRemoteBasePath";
import { useI18n } from "../../../i18n";
import { classifyToolError } from "../../../lib/classifyToolError";
import { providerChildSessionHref } from "../../../lib/providerChildSessions";
import {
  type LaunchOutcome,
  type LaunchStatus,
  agentPathName,
  launchStatus,
} from "../../../lib/subagentLaunch";
import { ProviderChildStatusBadge } from "../../ProviderChildStatus";
import { ThinkingIndicator } from "../../ThinkingIndicator";
import { Badge } from "../../ui/Badge";
import { ButtonBase, buttonClassName } from "../../ui/Button";
import { ContentBlockRenderer } from "../ContentBlockRenderer";
import type { ContentBlock } from "../types";
import styles from "./SubagentLaunchRow.module.css";

/** What a launch call and its result say, in any provider's spelling. */
export interface SubagentLaunch {
  /** The parent's description of the work, or the name it gave the child. */
  name?: string;
  /** Codex: the name or path that identifies the child to its parent. */
  taskName?: string;
  nickname?: string;
  prompt?: string;
  agentType?: string;
  model?: string;
  childId?: string;
  outcome?: LaunchOutcome;
  durationMs?: number;
  tokens?: number;
  /** Why the provider refused or failed the call. */
  reason?: string;
  /** The child's final answer, when the call returned it. */
  answer?: readonly ContentBlock[];
}

const MAX_PROMPT_TITLE = 140;

function promptTitle(prompt: string | undefined): string | undefined {
  const text = prompt?.replace(/\s+/g, " ").trim();
  return text && text.length > MAX_PROMPT_TITLE
    ? `${text.slice(0, MAX_PROMPT_TITLE - 1)}…`
    : text;
}

/** The name a launch gives its child before any summary names it. */
export function launchName(launch: SubagentLaunch): string | undefined {
  return (
    launch.name ||
    agentPathName(launch.taskName) ||
    launch.nickname ||
    launch.agentType ||
    promptTitle(launch.prompt)
  );
}

/** The child's answer as ordinary transcript prose. */
export function SubagentAnswer({
  answer,
}: {
  answer: readonly ContentBlock[];
}) {
  const { projectPath } = useSessionMetadata();
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const toggleThinkingExpanded = useCallback(
    () => setThinkingExpanded((current) => !current),
    [],
  );
  return (
    <div className={styles.answer} data-subagent-answer>
      {answer.map((block, index) => (
        <ContentBlockRenderer
          key={index}
          block={block}
          context={{
            isStreaming: false,
            theme: "dark",
            projectPath,
            thinkingExpanded,
            toggleThinkingExpanded,
          }}
        />
      ))}
    </div>
  );
}

/** The child's shared status badge, or the words for what only a call says. */
function LaunchStatusBadge({ status }: { status: LaunchStatus }) {
  const { t } = useI18n();
  switch (status) {
    case "launching":
      return (
        <ThinkingIndicator variant="pill" label={t("providerChildLaunching")} />
      );
    case "launched":
      return <Badge size="small">{t("providerChildLaunched")}</Badge>;
    case "timeout":
      return (
        <Badge size="small" tone="warning">
          {t("providerChildTimedOut")}
        </Badge>
      );
    case "unavailable":
      return (
        <Badge size="small" tone="warning">
          {t("providerChildUnavailable")}
        </Badge>
      );
    default:
      return <ProviderChildStatusBadge status={status} showSettled />;
  }
}

/**
 * One native subagent launch, for every provider. Name, type and status come
 * from the provider's record of the child as soon as there is one; until then,
 * and for a refused launch, from the call itself.
 */
export function SubagentLaunchRow({
  launch,
  status: callStatus,
  toolUseId,
  extra,
}: {
  launch: SubagentLaunch;
  status: ToolCallItem["status"];
  toolUseId?: string;
  extra?: ReactNode;
}) {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const { projectId, sessionId } = useSessionMetadata();
  const child = useLaunchedChild({ toolUseId, childId: launch.childId });
  const [expanded, setExpanded] = useRememberedDisclosureState(
    toolUseId ?? launch.childId ?? "",
    "subagent-answer",
    false,
  );
  const status = launchStatus(
    { status: callStatus, outcome: launch.outcome },
    child,
  );
  const name =
    child?.title ||
    launchName(launch) ||
    child?.agentType ||
    t("providerChildFallback");
  const agentType = child?.agentType || launch.agentType;
  const refusal = launch.reason ? classifyToolError(launch.reason) : undefined;
  const stats = [
    launch.durationMs === undefined
      ? ""
      : formatCommandDuration(launch.durationMs / 1000),
    launch.tokens === undefined
      ? ""
      : t("providerChildTokens", { count: launch.tokens.toLocaleString() }),
  ].filter(Boolean);
  const hasAnswer = !refusal && Boolean(launch.answer?.length);

  const header = (
    <>
      <span className={styles.disclosure} aria-hidden="true">
        {hasAnswer && (expanded ? "▼" : "▶")}
      </span>
      <span className={styles.summary}>
        <span className={styles.name} title={name} data-subagent-name>
          {name}
        </span>
        <span className={styles.facts}>
          {agentType && agentType !== name && (
            <Badge tone="info" size="small">
              {agentType}
            </Badge>
          )}
          {launch.model && (
            <Badge size="small">{displayModelId(launch.model)}</Badge>
          )}
          {refusal?.classification === "user_rejection" ? (
            <Badge size="small" tone="danger">
              {refusal.label}
            </Badge>
          ) : (
            <LaunchStatusBadge status={status} />
          )}
          {stats.length > 0 && (
            <span className={styles.stats}>{stats.join(" · ")}</span>
          )}
          {extra}
        </span>
      </span>
    </>
  );

  return (
    <div
      className={`${styles.row}${status === "failed" ? ` ${styles.failed}` : ""}`}
      data-subagent-launch={status}
    >
      <div className={styles.headerRow}>
        {hasAnswer ? (
          <ButtonBase
            className={`${styles.header} ${styles.expandable}`}
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {header}
          </ButtonBase>
        ) : (
          <div className={styles.header}>{header}</div>
        )}
        {child && (
          <Link
            className={buttonClassName({
              variant: "ghost",
              size: "small",
              className: styles.open,
            })}
            aria-label={t("providerChildOpenNamed", { name })}
            to={providerChildSessionHref(
              basePath,
              projectId,
              sessionId,
              child.id,
            )}
          >
            {t("providerChildOpen")}
          </Link>
        )}
      </div>
      {refusal && (
        <pre className={styles.reason} data-subagent-refusal>
          {refusal.cleanedMessage || launch.reason}
        </pre>
      )}
      {hasAnswer && expanded && launch.answer && (
        <SubagentAnswer answer={launch.answer} />
      )}
    </div>
  );
}

/** The call alone, where no result can follow, such as an approval. */
export function SubagentLaunchRequest({ launch }: { launch: SubagentLaunch }) {
  const { t } = useI18n();
  const [showPrompt, setShowPrompt] = useState(false);
  const name = launchName(launch) ?? t("providerChildFallback");
  return (
    <div>
      <div className={styles.request}>
        <span className={styles.name}>{name}</span>
        {launch.agentType && launch.agentType !== name && (
          <Badge tone="info" size="small">
            {launch.agentType}
          </Badge>
        )}
        {launch.model && (
          <Badge size="small">{displayModelId(launch.model)}</Badge>
        )}
      </div>
      {launch.prompt && (
        <>
          <ButtonBase
            className={buttonClassName({ variant: "ghost", size: "small" })}
            aria-expanded={showPrompt}
            onClick={() => setShowPrompt((current) => !current)}
          >
            {showPrompt
              ? t("providerChildHidePrompt")
              : t("providerChildShowPrompt")}
          </ButtonBase>
          {showPrompt && <pre className={styles.prompt}>{launch.prompt}</pre>}
        </>
      )}
    </div>
  );
}

/** The result alone, where the call is not at hand. */
export function SubagentLaunchResult({ launch }: { launch: SubagentLaunch }) {
  if (launch.reason)
    return <pre className={styles.reason}>{launch.reason}</pre>;
  return launch.answer?.length ? (
    <SubagentAnswer answer={launch.answer} />
  ) : (
    <LaunchStatusBadge status={launch.outcome ?? "launched"} />
  );
}
