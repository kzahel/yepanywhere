import type { ProjectBossEntry, ProjectBossRoster } from "@yep-anywhere/shared";
import { type ReactNode, useState } from "react";
import { useNavigate } from "react-router-dom";
import { bossHref, useBossBanner } from "../hooks/useBossBanner";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useProjectBossActions } from "../hooks/useProjectBossActions";
import { useProjectBosses } from "../hooks/useProjectBosses";
import { useProjectName } from "../hooks/useProjectName";
import { useI18n } from "../i18n";
import menuStyles from "./SessionMenu.module.css";
import { MenuGroup, MenuItem, MenuLinkItem } from "./ui/Menu";

const BOSS_ICON = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="8" y="3" width="8" height="5" rx="1" />
    <rect x="2" y="16" width="8" height="5" rx="1" />
    <rect x="14" y="16" width="8" height="5" rx="1" />
    <path d="M12 8v4M6 16v-4h12v4" />
  </svg>
);

/**
 * A session menu's boss entries, which follow the part this session has
 * (topics/project-boss.md). Nothing where bosses are unavailable.
 */
interface BossMenuProps {
  sessionId: string;
  projectId: string;
  onNavigate?: () => void;
}

export function ProjectBossMenuItems(props: BossMenuProps) {
  const roster = useProjectBosses();
  return roster.enabled ? <BossItems {...props} roster={roster} /> : null;
}

function BossItems({
  sessionId,
  projectId,
  roster,
  onNavigate,
}: BossMenuProps & {
  roster: ProjectBossRoster;
}) {
  const { t } = useI18n();
  const { bosses } = roster;
  const { boss, isHidden, setHidden } = useBossBanner(roster, sessionId);
  const actions = useProjectBossActions();
  const projectName = useProjectName();
  const [choosing, setChoosing] = useState(false);

  const item = (key: string, label: ReactNode, action: () => unknown) => (
    <MenuItem key={key} icon={BOSS_ICON} onSelect={() => void action()}>
      {label}
    </MenuItem>
  );
  if (bosses.some((boss) => boss.sessionId === sessionId))
    return item("stop", t("projectBossStop"), () => actions.end(sessionId));

  if (boss)
    return (
      <>
        {isHidden && (
          <>
            <OpenBossLink boss={boss} onNavigate={onNavigate} />
            {item("show", t("projectBossShowBanner"), () => setHidden(false))}
          </>
        )}
        {item("remove", t("projectBossRemove"), () => actions.end(sessionId))}
      </>
    );

  const own = bosses.find((boss) => boss.projectId === projectId);
  const others = bosses.filter((boss) => boss !== own);
  const bossTitle = (title: string | undefined) =>
    title || t("projectBossUntitled");
  if (own && !others.length)
    return item(
      "add",
      t("projectBossAdd", { title: bossTitle(own.title) }),
      () => actions.add(sessionId, own.projectId),
    );
  return (
    <>
      {!own &&
        item("make", t("projectBossMake"), () => actions.makeBoss(sessionId))}
      <MenuItem
        keepOpen
        icon={BOSS_ICON}
        aria-expanded={choosing}
        onSelect={() => setChoosing((open) => !open)}
      >
        {t("projectBossAssign")}
      </MenuItem>
      {choosing && (
        <div className={menuStyles.categoryChoices}>
          <MenuGroup>
            {(own ? [own, ...others] : others).map((boss) =>
              item(
                boss.sessionId,
                boss === own
                  ? bossTitle(boss.title)
                  : t("projectBossOfProject", {
                      title: bossTitle(boss.title),
                      project: projectName(boss.projectId),
                    }),
                () => actions.add(sessionId, boss.projectId),
              ),
            )}
            {!own &&
              actions.canStartAtOnce &&
              item("new", t("projectBossNewSession"), () =>
                actions.startOver(sessionId, projectId, false),
              )}
            {!own &&
              item("new-options", t("projectBossNewSessionOptions"), () =>
                actions.startOver(sessionId, projectId, true),
              )}
          </MenuGroup>
        </div>
      )}
    </>
  );
}

function OpenBossLink({
  boss,
  onNavigate,
}: {
  boss: ProjectBossEntry;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const href = bossHref(useRemoteBasePath(), boss);
  return (
    <MenuLinkItem
      icon={BOSS_ICON}
      href={href}
      onNavigate={(event) => {
        event.preventDefault();
        void navigate(href);
        onNavigate?.();
      }}
    >
      {t("projectBossOpen", { title: boss.title || t("projectBossUntitled") })}
    </MenuLinkItem>
  );
}
