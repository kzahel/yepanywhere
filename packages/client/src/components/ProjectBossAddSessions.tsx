import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import { useProjectBossActions } from "../hooks/useProjectBossActions";
import { useProjectBosses } from "../hooks/useProjectBosses";
import { useI18n } from "../i18n";
import { formatBriefAge } from "../lib/sessionAge";
import { getSessionDisplayTitle } from "../utils";
import styles from "./ProjectBossAddSessions.module.css";
import { Button } from "./ui/Button";
import { Menu, MenuItem, useMenuTrigger } from "./ui/Menu";

/** How many of the project's latest sessions the picker offers. */
const OFFERED_SESSIONS = 40;

/**
 * The boss's own way to gather sessions: its project's recent ones, ticked
 * while they are under it. The menu stays open, so several take one visit.
 */
export function ProjectBossAddSessions({
  sessionId,
  projectId,
}: {
  sessionId: string;
  projectId: string;
}) {
  const { t } = useI18n();
  const menu = useMenuTrigger();
  const { members, bosses } = useProjectBosses();
  const actions = useProjectBossActions();
  const [sessions, setSessions] = useState<GlobalSessionItem[]>();
  const [failed, setFailed] = useState(false);
  // One change at a time, so ticks never answer out of order.
  const [saving, setSaving] = useState<string>();

  useEffect(() => {
    if (!menu.open) return;
    let current = true;
    setFailed(false);
    api
      .getGlobalSessions({
        project: projectId,
        limit: OFFERED_SESSIONS,
        summaryMode: "retained",
      })
      .then(
        (page) => current && setSessions(page.sessions),
        () => current && setFailed(true),
      );
    return () => {
      current = false;
    };
  }, [menu.open, projectId]);

  const joined = useMemo(
    () => new Map(members.map((member) => [member.sessionId, member])),
    [members],
  );
  const offered = sessions?.filter(
    ({ id, isArchived }) =>
      id !== sessionId &&
      !isArchived &&
      !bosses.some((boss) => boss.sessionId === id),
  );
  const toggle = async (id: string, checked: boolean) => {
    if (saving) return;
    setSaving(id);
    await (checked ? actions.end(id) : actions.add(id, projectId));
    setSaving(undefined);
  };

  return (
    <>
      <Button {...menu.triggerProps} variant="ghost" size="small">
        {t("projectBossAddSessions")}
      </Button>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        placement="top-start"
        aria-label={t("projectBossAddSessions")}
        className={styles.menu}
      >
        {!offered?.length && (
          <p className={styles.note} role="status">
            {t(
              failed
                ? "projectBossSessionsFailed"
                : offered
                  ? "projectBossSessionsNone"
                  : "projectBossSessionsLoading",
            )}
          </p>
        )}
        {offered?.map((session) => {
          const checked = joined.get(session.id)?.projectId === projectId;
          return (
            <MenuItem
              key={session.id}
              kind="checkbox"
              checked={checked}
              keepOpen
              shortcut={formatBriefAge(session.updatedAt)}
              disabled={saving !== undefined && saving !== session.id}
              onSelect={() => void toggle(session.id, checked)}
            >
              {getSessionDisplayTitle(session)}
            </MenuItem>
          );
        })}
      </Menu>
    </>
  );
}
