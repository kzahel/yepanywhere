import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import { useMemo } from "react";
import {
  type SessionSubagentsOptions,
  useSessionSubagents,
} from "../hooks/useSessionSubagents";
import { useProjectBosses } from "../hooks/useProjectBosses";
import {
  ComposerProviderPhaseBar,
  type ComposerProviderPhaseBarProps,
} from "./ComposerProviderPhaseBar";
import styles from "./ComposerRails.module.css";
import { ComposerSubagentsBar } from "./ComposerSubagentsBar";
import { ProjectBossAddSessions } from "./ProjectBossAddSessions";

interface ComposerRailsProps
  extends Omit<
      ComposerProviderPhaseBarProps,
      "ownsProcess" | "runningChildren"
    >,
    Pick<
      SessionSubagentsOptions,
      | "basePath"
      | "processId"
      | "processState"
      | "projectId"
      | "sessionId"
      | "streamConnected"
    > {
  /** The loaded session; the subagents rail waits for it. */
  session: { providerChildren?: ProviderChildSessionSummary[] } | null;
}

/**
 * The rows above the composer: what the provider waits on or holds, then the
 * session's subagents. One read of the subagents feeds both, so the first
 * leaves out exactly the children the second shows running.
 */
export function ComposerRails(props: ComposerRailsProps) {
  return (
    <div className={styles.rails}>
      {props.session && !props.hidden ? (
        <SessionRails key={props.sessionId} {...props} />
      ) : (
        <ComposerProviderPhaseBar
          {...props}
          ownsProcess={Boolean(props.processId)}
        />
      )}
    </div>
  );
}

function SessionRails(props: ComposerRailsProps) {
  const { basePath, processId, processState, projectId } = props;
  const { bosses, members, removed } = useProjectBosses();
  const isBoss = bosses.some(({ sessionId }) => sessionId === props.sessionId);
  const underBoss = useMemo(
    () =>
      isBoss
        ? {
            members: members.filter((member) => member.projectId === projectId),
            elsewhere: new Set([
              ...(removed ?? []),
              ...[...members, ...bosses]
                .filter((entry) => entry.projectId !== projectId)
                .map(({ sessionId }) => sessionId),
            ]),
          }
        : undefined,
    [bosses, isBoss, members, projectId, removed],
  );
  const { groups, nativeGroups, runningChildren } = useSessionSubagents({
    underBoss,
    basePath,
    processId,
    processState,
    projectId,
    providerChildrenFromSession: props.session?.providerChildren,
    sessionId: props.sessionId,
    sessionLiveness: props.sessionLiveness,
    streamConnected: props.streamConnected,
  });
  return (
    <>
      <ComposerProviderPhaseBar
        {...props}
        ownsProcess={Boolean(processId)}
        runningChildren={runningChildren}
      />
      {nativeGroups && <ComposerSubagentsBar groups={nativeGroups} />}
      <ComposerSubagentsBar
        groups={groups}
        isBoss={isBoss}
        footer={
          isBoss ? (
            <ProjectBossAddSessions
              sessionId={props.sessionId}
              projectId={projectId}
            />
          ) : undefined
        }
      />
    </>
  );
}
