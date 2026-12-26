import type { ProjectBossEntry, ProjectBossRoster } from "@yep-anywhere/shared";
import { useSyncExternalStore } from "react";
import { createLocalStorageBoolean } from "../lib/localStorageValue";
import { UI_KEYS } from "../lib/storageKeys";

const hidden = createLocalStorageBoolean(UI_KEYS.bossBannerHidden, false);

export function useBossBanner(
  { bosses, members }: ProjectBossRoster,
  sessionId: string,
) {
  const isHidden = useSyncExternalStore(
    hidden.subscribe,
    hidden.read,
    hidden.read,
  );
  const projectId = members.find(
    (member) => member.sessionId === sessionId,
  )?.projectId;
  const boss = projectId
    ? bosses.find((entry) => entry.projectId === projectId)
    : undefined;
  return { boss, isHidden, setHidden: hidden.set };
}

export function bossHref(basePath: string, boss: ProjectBossEntry) {
  return `${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(boss.projectId)}/sessions/${encodeURIComponent(boss.sessionId)}`;
}
