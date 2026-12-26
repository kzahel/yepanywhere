import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { displayModelId } from "@yep-anywhere/shared";
import { formatCommandDuration } from "@yep-anywhere/shared/transcript/shellToolOutput";
import { type ReactNode, useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { usePublicShareContext } from "../../../contexts/PublicShareContext";
import { usePublicShareDelegation } from "../../../contexts/PublicShareDelegationContext";
import { useRememberedDisclosureState } from "../../../contexts/RememberedDisclosureStateContext";
import { useSessionMetadata } from "../../../contexts/SessionMetadataContext";
import { useLaunchedChild } from "../../../contexts/SubagentLaunchContext";
import { useRemoteBasePath } from "../../../hooks/useRemoteBasePath";
import { useI18n } from "../../../i18n";
import { classifyToolError } from "../../../lib/classifyToolError";
import { providerChildSessionHref } from "../../../lib/providerChildSessions";
import { type LaunchStatus, launchStatus } from "../../../lib/subagentLaunch";
import { ProviderChildStatusBadge } from "../../ProviderChildStatus";
import { ThinkingIndicator } from "../../ThinkingIndicator";
import { Badge } from "../../ui/Badge";
import { ButtonBase, buttonClassName } from "../../ui/Button";
import { ContentBlockRenderer } from "../ContentBlockRenderer";
import type { ContentBlock } from "../types";
import styles from "./SubagentLaunchRow.module.css";
import {
  type SubagentLaunch,
  launchName,
  startedLaunch,
} from "./subagentLaunchCall";

/** The child's answer as ordinary transcript prose. */
function SubagentAnswer({ answer }: { answer: readonly ContentBlock[] }) {
  const { projectPath } = useSessionMetadata().files;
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

/** Opens the child's own transcript; in a public share, only when the owner
 * included it. */
function OpenChildLink({ childId, name }: { childId: string; name: string }) {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const { projectId, sessionId } = useSessionMetadata();
  const publicShare = usePublicShareContext();
  const delegation = usePublicShareDelegation();
  const to = publicShare
    ? delegation?.memberLink(childId)
    : providerChildSessionHref(basePath, projectId, sessionId, childId);
  return to ? (
    <Link
      className={buttonClassName({
        variant: "ghost",
        size: "small",
        className: styles.open,
      })}
      aria-label={t("providerChildOpenNamed", { name })}
      to={to}
    >
      {t("providerChildOpen")}
    </Link>
  ) : null;
}

/**
 * One native subagent launch, for every provider. Name, type and status come
 * from the provider's record of the child as soon as there is one; until then,
 * and for a refused launch, from the call itself.
 */
export function SubagentLaunchRow({
  launch: call,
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
  const known = useLaunchedChild({ toolUseId, childId: call.childId });
  // Only a child's own record that names this call proves that it started.
  const launch =
    toolUseId && known?.toolUseId === toolUseId ? startedLaunch(call) : call;
  const child = launch.refused ? undefined : known;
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
        {child && <OpenChildLink childId={child.id} name={name} />}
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
