import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import {
  type SessionSubagentsOptions,
  useSessionSubagents,
} from "../hooks/useSessionSubagents";
import {
  ComposerProviderPhaseBar,
  type ComposerProviderPhaseBarProps,
} from "./ComposerProviderPhaseBar";
import styles from "./ComposerRails.module.css";
import { ComposerSubagentsBar } from "./ComposerSubagentsBar";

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
          ownsProcess={props.processId !== null}
        />
      )}
    </div>
  );
}

function SessionRails(props: ComposerRailsProps) {
  const { basePath, processId, processState, projectId } = props;
  const { groups, runningChildren } = useSessionSubagents({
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
        ownsProcess={processId !== null}
        runningChildren={runningChildren}
      />
      <ComposerSubagentsBar groups={groups} />
    </>
  );
}
