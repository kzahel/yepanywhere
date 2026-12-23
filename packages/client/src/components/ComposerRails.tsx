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
  extends Omit<ComposerProviderPhaseBarProps, "listedChildren">,
    Pick<
      SessionSubagentsOptions,
      "basePath" | "processState" | "projectId" | "sessionId"
    > {
  /** The loaded session; the subagents rail waits for it. */
  session: { providerChildren?: ProviderChildSessionSummary[] } | null;
}

/**
 * The rows above the composer: what the provider waits on or holds, then the
 * session's subagents. One read of the subagents feeds both, so the first
 * never repeats a child the second lists.
 */
export function ComposerRails(props: ComposerRailsProps) {
  return (
    <div className={styles.rails}>
      {props.session && !props.hidden ? (
        <SessionRails key={props.sessionId} {...props} />
      ) : (
        <ComposerProviderPhaseBar {...props} />
      )}
    </div>
  );
}

function SessionRails(props: ComposerRailsProps) {
  const { basePath, ownsProcess, processState, projectId } = props;
  const { groups, nativeChildren } = useSessionSubagents({
    basePath,
    ownsProcess,
    processState,
    projectId,
    providerChildrenFromSession: props.session?.providerChildren,
    sessionId: props.sessionId,
    sessionLiveness: props.sessionLiveness,
  });
  return (
    <>
      <ComposerProviderPhaseBar {...props} listedChildren={nativeChildren} />
      <ComposerSubagentsBar groups={groups} />
    </>
  );
}
