import type { ProjectBossEntry } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { bossHref, useBossBanner } from "../hooks/useBossBanner";
import { useProjectBossActions } from "../hooks/useProjectBossActions";
import { useProjectBosses } from "../hooks/useProjectBosses";
import { useI18n } from "../i18n";
import { SessionParentBar } from "./SessionParentBar";
import { XIcon } from "./QueuedMessageActions";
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
  const { boss, isHidden, setHidden } = useBossBanner(
    useProjectBosses(),
    sessionId,
  );
  if (!boss) return creator;
  return (
    <>
      {boss.sessionId !== creatorId && creator}
      {!isHidden && (
        <BossBar
          basePath={basePath}
          sessionId={sessionId}
          boss={boss}
          onHide={() => setHidden(true)}
        />
      )}
    </>
  );
}

function BossBar({
  basePath,
  sessionId,
  boss,
  onHide,
}: {
  onHide: () => void;
  basePath: string;
  sessionId: string;
  boss: ProjectBossEntry;
}) {
  const { t } = useI18n();
  const { end } = useProjectBossActions();
  return (
    <SessionParentBar
      href={bossHref(basePath, boss)}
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
      <Button
        variant="ghost"
        size="small"
        title={t("projectBossHideBanner")}
        aria-label={t("projectBossHideBanner")}
        onClick={onHide}
      >
        <XIcon size={16} />
      </Button>
    </SessionParentBar>
  );
}
