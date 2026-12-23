import {
  Component,
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { useI18n } from "../i18n";
import type { MessageHydration } from "../lib/sessionDetail/messageHydration";
import {
  type AbsentBodyStatus,
  type RevealPhase,
  RevealedBodies,
} from "../lib/sessionDetail/revealedBodies";
import {
  type AbsentBodies,
  NO_ABSENT_BODIES,
  collectAbsentBodies,
} from "../lib/sessionDetail/trimmedRows";
import styles from "./TrimmedRowsContext.module.css";

const TrimmedRowsContext = createContext<RevealedBodies | null>(null);
const subscribeToNothing = () => () => {};
const idlePhase = (): RevealPhase => "idle";

/** Status of a row's missing bodies, or null when none is missing. */
export function useAbsentBodies(messageIds: readonly string[]): {
  status: AbsentBodyStatus | null;
  retry?: () => void;
} {
  const bodies = useContext(TrimmedRowsContext);
  const absent = messageIds.length > 0;
  const status = useSyncExternalStore(
    absent && bodies ? bodies.subscribe : subscribeToNothing,
    () => {
      if (!absent) return null;
      // Nothing here can fetch the body, so do not promise that it will come.
      return bodies ? bodies.statusOf(messageIds) : "error";
    },
  );
  return { status, retry: bodies?.retry };
}

interface PlaceKeeperProps {
  absent: AbsentBodies;
  items: readonly RenderItem[];
  phase: RevealPhase;
  /** False until something trimmed was loaded: then nothing here applies. */
  active: boolean;
  captureReadingPosition: () => (() => void) | null;
  children: ReactNode;
}

interface Place {
  restorePosition: (() => void) | null;
  focusedSummary: Element | null | undefined;
  focusedSummaryRowId: string | null;
}

const SUMMARY = "[data-conversation-activity-summary]";

function summaryRowId(summary: Element): string | null {
  const row = summary.closest<HTMLElement>("[data-render-id]");
  return row?.dataset.renderId ?? null;
}

/**
 * Bodies arrive in a deferred render, long after the request that asked for
 * them, so only the commit itself knows when rows are about to grow. That
 * moment, before the DOM changes, is what a class component can still see.
 */
class PlaceKeeper extends Component<PlaceKeeperProps> {
  override getSnapshotBeforeUpdate(previous: PlaceKeeperProps): Place | null {
    const { absent, active, items, phase, captureReadingPosition } = this.props;
    if (!active) return null;
    const failureChanged =
      phase !== previous.phase &&
      (phase === "error" || previous.phase === "error");
    const bodiesArrived =
      absent !== previous.absent &&
      previous.absent.rowIds.size > 0 &&
      items.some(
        (item) =>
          previous.absent.rowIds.has(item.id) && !absent.rowIds.has(item.id),
      );
    // Expanding a turn can replace the summary that was just activated.
    const focusedSummary = document.activeElement?.closest(SUMMARY);
    return {
      restorePosition:
        failureChanged || bodiesArrived ? captureReadingPosition() : null,
      focusedSummary,
      focusedSummaryRowId: focusedSummary ? summaryRowId(focusedSummary) : null,
    };
  }

  override componentDidUpdate(
    _previous: PlaceKeeperProps,
    _state: unknown,
    place: Place | null,
  ) {
    place?.restorePosition?.();
    if (!place?.focusedSummaryRowId || place.focusedSummary?.isConnected)
      return;
    if (document.activeElement !== document.body) return;
    for (const summary of document.querySelectorAll<HTMLElement>(SUMMARY)) {
      if (summaryRowId(summary) !== place.focusedSummaryRowId) continue;
      summary.focus({ preventScroll: true });
      return;
    }
  }

  override render() {
    return this.props.children;
  }
}

/**
 * Keeps the promise that no displayed row stays without its body: requests
 * what is missing, tells rows how that is going, and holds the reading
 * position when bodies land. Without trimmed messages it renders nothing.
 */
export function TrimmedRowsProvider({
  items,
  hydration,
  paused = false,
  captureReadingPosition,
  children,
}: {
  /** The rows on screen, as projected for the current view. */
  items: readonly RenderItem[];
  hydration?: MessageHydration;
  /** A parked view neither requests nor remembers failures. */
  paused?: boolean;
  /** Returns how to restore the position, or null when something else will. */
  captureReadingPosition: () => (() => void) | null;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const bodies = useMemo(
    () => (hydration ? new RevealedBodies(hydration) : null),
    [hydration],
  );
  const absent = useMemo(() => collectAbsentBodies(items), [items]);
  useEffect(() => {
    bodies?.reveal((paused ? NO_ABSENT_BODIES : absent).messageIds);
  }, [bodies, absent, paused]);
  const phase = useSyncExternalStore(
    bodies?.subscribe ?? subscribeToNothing,
    bodies?.phase ?? idlePhase,
  );
  // A live region has to exist before it changes, and to outlive the last
  // trimmed row to say that the bodies arrived.
  const hadTrimmed = useRef(false);
  hadTrimmed.current ||= items.some((item) =>
    item.sourceMessages.some(isBodyTrimmed),
  );
  const announcement = {
    idle: "",
    loading: t("conversationBodiesAnnounceLoading"),
    loaded: t("conversationBodiesAnnounceLoaded"),
    error: t("conversationBodiesAnnounceFailed"),
  }[phase];
  return (
    <TrimmedRowsContext.Provider value={bodies}>
      {hadTrimmed.current && (
        <span
          className={styles.srOnly}
          role="status"
          data-absent-bodies-announcement
        >
          {announcement}
        </span>
      )}
      <PlaceKeeper
        active={hadTrimmed.current}
        absent={absent}
        items={items}
        phase={phase}
        captureReadingPosition={captureReadingPosition}
      >
        {children}
      </PlaceKeeper>
    </TrimmedRowsContext.Provider>
  );
}
