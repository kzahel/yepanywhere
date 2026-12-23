import { useI18n } from "../i18n";
import type { LaunchStatus } from "../lib/subagentLaunch";
import { Badge, type BadgeTone } from "./ui/Badge";
import { Spinner } from "./ui/Spinner";

const TONES: Record<LaunchStatus, BadgeTone> = {
  running: "info",
  completed: "success",
  failed: "danger",
  interrupted: "warning",
  timeout: "warning",
  finished: "neutral",
  launched: "neutral",
  unavailable: "warning",
};

/** A native subagent's status, worded alike on its launch row and its page. */
export function SubagentStatusBadge({
  status,
  label,
}: {
  status: LaunchStatus;
  /** Replaces the status word with a more exact one, such as "Declined". */
  label?: string;
}) {
  const { t } = useI18n();
  const words: Record<LaunchStatus, string> = {
    running: t("providerChildRunning"),
    completed: t("providerChildCompleted"),
    failed: t("providerChildFailed"),
    interrupted: t("providerChildInterrupted"),
    timeout: t("providerChildTimedOut"),
    finished: t("providerChildFinished"),
    launched: t("providerChildLaunched"),
    unavailable: t("providerChildUnavailable"),
  };
  return (
    <Badge
      tone={TONES[status]}
      size="small"
      icon={status === "running" ? <Spinner size="small" /> : undefined}
    >
      {label ?? words[status]}
    </Badge>
  );
}
