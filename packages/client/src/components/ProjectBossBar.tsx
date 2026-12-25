import type { ProjectBossEntry } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { useProjectBossActions } from "../hooks/useProjectBossActions";
import { useProjectBosses } from "../hooks/useProjectBosses";
import { useI18n } from "../i18n";
import { SessionParentBar } from "./SessionParentBar";
import { Button } from "./ui/Button";

/**
 * Names the boss a session is under, and takes the session off its roster.
 * `creator` is the bar for the session that created this one, left out when
 * that is the same boss.
 */
export function ProjectBossBar({
  basePath,
  sessionId,
  creatorId,
  creator,
}: {
  basePath: string;
  sessionId: string;
  creatorId?: string;
  creator: ReactNode;
}) {
  const { bosses, members } = useProjectBosses();
  const projectId = members.find(
    (member) => member.sessionId === sessionId,
  )?.projectId;
  const boss = projectId
    ? bosses.find((candidate) => candidate.projectId === projectId)
    : undefined;
  if (!boss) return creator;
  return (
    <>
      {boss.sessionId !== creatorId && creator}
      <BossBar basePath={basePath} sessionId={sessionId} boss={boss} />
    </>
  );
}

function BossBar({
  basePath,
  sessionId,
  boss,
}: {
  basePath: string;
  sessionId: string;
  boss: ProjectBossEntry;
}) {
  const { t } = useI18n();
  const { end } = useProjectBossActions();
  return (
    <SessionParentBar
      href={`${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(boss.projectId)}/sessions/${encodeURIComponent(boss.sessionId)}`}
      label={t("projectBossBarLabel")}
      title={boss.title || t("projectBossUntitled")}
    >
      <Button
        variant="ghost"
        size="small"
        onClick={() => void end(sessionId)}
        title={t("projectBossRemove")}
      >
        {t("projectBossBarRemove")}
      </Button>
    </SessionParentBar>
  );
}
