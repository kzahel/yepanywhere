import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ConversationThinkingPreviewSlot } from "@yep-anywhere/shared/transcript/items";
import {
  getConversationViewPreference,
  getConversationViewTurnLimit,
  subscribeConversationViewPreference,
  subscribeConversationViewTurnLimit,
} from "./useConversationView";
import type { PreserveTranscriptScroll } from "./useTranscriptHeightPreservation";

export const EMPTY_THINKING_PREVIEW_SLOTS =
  new Set<ConversationThinkingPreviewSlot>();

export type ConversationViewState = ReturnType<typeof useConversationViewState>;

/**
 * Conversation View's ephemeral state for one session: how many turns are
 * shown, which activities are expanded, and which thinking previews the reader
 * collapsed or dismissed. State kept for another key reads as the default.
 */
export function useConversationViewState({
  conversationViewStateKey,
  effectiveConversationViewEnabled,
}: {
  conversationViewStateKey?: string;
  effectiveConversationViewEnabled: boolean;
}) {
  const previousConversationViewEnabledRef = useRef(
    effectiveConversationViewEnabled,
  );
  const [conversationViewTurnLimit, setConversationViewTurnLimit] = useState(
    getConversationViewTurnLimit,
  );
  const [conversationWindowExpansion, setConversationWindowExpansion] =
    useState({
      stateKey: conversationViewStateKey,
      bounded: false,
      additionalTurns: 0,
    });
  const [expandedConversationActivityIds, setExpandedConversationActivityIds] =
    useState<ReadonlySet<string>>(() => new Set());
  const [
    conversationThinkingPreviewState,
    setConversationThinkingPreviewState,
  ] = useState<{
    stateKey: string | undefined;
    collapsedSlots: ReadonlySet<ConversationThinkingPreviewSlot>;
    dismissedSlots: ReadonlySet<ConversationThinkingPreviewSlot>;
  }>(() => ({
    stateKey: conversationViewStateKey,
    collapsedSlots: new Set(),
    dismissedSlots: new Set(),
  }));
  const conversationViewActivated =
    !previousConversationViewEnabledRef.current &&
    effectiveConversationViewEnabled;
  const conversationWindowIsBounded =
    conversationWindowExpansion.stateKey === conversationViewStateKey
      ? conversationWindowExpansion.bounded || conversationViewActivated
      : conversationViewActivated;
  const additionalConversationTurns =
    conversationWindowExpansion.stateKey === conversationViewStateKey
      ? conversationWindowExpansion.additionalTurns
      : 0;
  const collapsedConversationThinkingPreviewSlots =
    conversationThinkingPreviewState.stateKey === conversationViewStateKey
      ? conversationThinkingPreviewState.collapsedSlots
      : EMPTY_THINKING_PREVIEW_SLOTS;
  const dismissedConversationThinkingPreviewSlots =
    conversationThinkingPreviewState.stateKey === conversationViewStateKey
      ? conversationThinkingPreviewState.dismissedSlots
      : EMPTY_THINKING_PREVIEW_SLOTS;

  useLayoutEffect(() => {
    const previousEnabled = previousConversationViewEnabledRef.current;
    previousConversationViewEnabledRef.current =
      effectiveConversationViewEnabled;
    if (
      conversationWindowExpansion.stateKey === conversationViewStateKey &&
      previousEnabled === effectiveConversationViewEnabled
    ) {
      return;
    }
    setConversationWindowExpansion({
      stateKey: conversationViewStateKey,
      bounded: !previousEnabled && effectiveConversationViewEnabled,
      additionalTurns: 0,
    });
  }, [
    conversationViewStateKey,
    conversationWindowExpansion.stateKey,
    effectiveConversationViewEnabled,
  ]);

  return {
    additionalConversationTurns,
    collapsedConversationThinkingPreviewSlots,
    conversationViewTurnLimit,
    conversationWindowIsBounded,
    dismissedConversationThinkingPreviewSlots,
    expandedConversationActivityIds,
    setConversationThinkingPreviewState,
    setConversationViewTurnLimit,
    setConversationWindowExpansion,
    setExpandedConversationActivityIds,
  };
}

/** Applies preference changes made elsewhere, holding the reading position. */
export function useConversationViewPreferences({
  conversationView,
  conversationViewStateKey,
  preserveScrollAfterTranscriptHeightChange,
  setConversationViewEnabled,
}: {
  conversationView: ConversationViewState;
  conversationViewStateKey?: string;
  preserveScrollAfterTranscriptHeightChange: PreserveTranscriptScroll;
  setConversationViewEnabled: Dispatch<SetStateAction<boolean>>;
}) {
  const { setConversationViewTurnLimit, setConversationWindowExpansion } =
    conversationView;
  useEffect(
    () =>
      subscribeConversationViewPreference(() => {
        preserveScrollAfterTranscriptHeightChange(() => {
          setConversationViewEnabled(getConversationViewPreference());
        });
      }),
    [preserveScrollAfterTranscriptHeightChange, setConversationViewEnabled],
  );

  useEffect(
    () =>
      subscribeConversationViewTurnLimit(() => {
        preserveScrollAfterTranscriptHeightChange(() => {
          setConversationViewTurnLimit(getConversationViewTurnLimit());
          setConversationWindowExpansion((previous) => ({
            stateKey: conversationViewStateKey,
            bounded:
              previous.stateKey === conversationViewStateKey
                ? previous.bounded
                : false,
            additionalTurns: 0,
          }));
        });
      }),
    [
      conversationViewStateKey,
      preserveScrollAfterTranscriptHeightChange,
      setConversationWindowExpansion,
      setConversationViewTurnLimit,
    ],
  );
}
