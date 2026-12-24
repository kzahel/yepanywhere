import {
  Component,
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import type {
  ConversationActivityItem,
  RenderItem,
} from "@yep-anywhere/shared/transcript/items";
import { useI18n } from "../i18n";
import type { MessageHydration } from "../lib/sessionDetail/messageHydration";
import {
  type AbsentBodyStatus,
  type RevealPhase,
  RevealedBodies,
} from "../lib/sessionDetail/revealedBodies";
import type { RenderTimelineEntry } from "../lib/sessionDetail/timeline";
import {
  type AbsentBodies,
  NO_ABSENT_BODIES,
  absentBodyIds,
  collectAbsentBodies,
} from "../lib/sessionDetail/trimmedRows";
import styles from "./TrimmedRowsContext.module.css";

interface TrimmedRows {
  bodies: RevealedBodies | null;
  /**
   * Whether this view ever loaded a trimmed row. Before that, nothing may look
   * through a turn or the transcript for them: both can be long, and they
   * change with every stream update.
   */
  seen: boolean;
}

const TrimmedRowsContext = createContext<TrimmedRows>({
  bodies: null,
  seen: false,
});
const subscribeToNothing = () => () => {};
const never = () => false;
const NO_ITEMS: readonly RenderItem[] = [];
const NO_IDS: readonly string[] = [];
const idlePhase = (): RevealPhase => "idle";

/** Status of a row's missing bodies, or null when none is missing. */
export function useAbsentBodies(messageIds: readonly string[]): {
  status: AbsentBodyStatus | null;
  retry?: () => void;
} {
  const { bodies } = useContext(TrimmedRowsContext);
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

/** The trimmed messages that an activity summary's turn still needs. */
export function useAbsentTurnBodyIds(
  item: ConversationActivityItem,
): readonly string[] {
  const { seen } = useContext(TrimmedRowsContext);
  return useMemo(() => (seen ? absentBodyIds(item) : NO_IDS), [item, seen]);
}

interface PlaceKeeperProps {
  absent: AbsentBodies;
  items: readonly RenderItem[];
  phase: RevealPhase;
  /** False until something trimmed was loaded: before that no bodies arrive. */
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
 * Keeps the reader's focus and position through a commit that moves them.
 *
 * Bodies arrive in a deferred render, long after the request that asked for
 * them, so only the commit itself knows when rows are about to grow. That
 * moment, before the DOM changes, is what a class component can still see.
 */
class PlaceKeeper extends Component<PlaceKeeperProps> {
  override getSnapshotBeforeUpdate(previous: PlaceKeeperProps): Place | null {
    const { absent, active, items, phase, captureReadingPosition } = this.props;
    // Expanding a turn can replace the summary that was just activated.
    const focusedSummary = document.activeElement?.closest(SUMMARY);
    const focusedSummaryRowId = focusedSummary
      ? summaryRowId(focusedSummary)
      : null;
    if (!active)
      return { restorePosition: null, focusedSummary, focusedSummaryRowId };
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
    return {
      restorePosition:
        failureChanged || bodiesArrived ? captureReadingPosition() : null,
      focusedSummary,
      focusedSummaryRowId,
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
 * Keeps the promise that no revealed row stays without its body: requests
 * what is missing, tells rows how that is going, and holds the reading
 * position when bodies land. Without trimmed messages it renders nothing, and
 * only keeps the focus on an activity summary.
 */
export function TrimmedRowsProvider({
  entries,
  hydration,
  paused = false,
  captureReadingPosition,
  children,
}: {
  /**
   * The timeline as revealed so far: without turns that search filters out or
   * that the first render has not reached yet.
   */
  entries: readonly RenderTimelineEntry[];
  hydration?: MessageHydration;
  /** A parked view neither requests nor remembers failures. */
  paused?: boolean;
  /** Returns how to restore the position, or null when something else will. */
  captureReadingPosition: () => (() => void) | null;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const seen = useSyncExternalStore(
    hydration?.subscribe ?? subscribeToNothing,
    hydration?.hasSeenTrimmedRows ?? never,
  );
  const bodies = useMemo(
    () => (hydration ? new RevealedBodies(hydration) : null),
    [hydration],
  );
  const context = useMemo(() => ({ bodies, seen }), [bodies, seen]);
  const items = useMemo(
    () =>
      seen
        ? entries.flatMap((entry) =>
            entry.kind === "turn" ? entry.group.items : [],
          )
        : NO_ITEMS,
    [entries, seen],
  );
  const absent = useMemo(() => collectAbsentBodies(items), [items]);
  useEffect(() => {
    bodies?.reveal((paused ? NO_ABSENT_BODIES : absent).messageIds);
  }, [bodies, absent, paused]);
  const phase = useSyncExternalStore(
    bodies?.subscribe ?? subscribeToNothing,
    bodies?.phase ?? idlePhase,
  );
  const announcement = {
    idle: "",
    loading: t("conversationBodiesAnnounceLoading"),
    loaded: t("conversationBodiesAnnounceLoaded"),
    error: t("conversationBodiesAnnounceFailed"),
  }[phase];
  return (
    <TrimmedRowsContext.Provider value={context}>
      {/* A live region has to exist before it changes, and to outlive the last
          trimmed row to say that the bodies arrived. */}
      {seen && (
        <span
          className={styles.srOnly}
          role="status"
          data-absent-bodies-announcement
        >
          {announcement}
        </span>
      )}
      <PlaceKeeper
        active={seen}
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
