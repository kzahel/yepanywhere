import { memo } from "react";
import type {
  ConversationThinkingPreviewSlot,
  RenderItem,
} from "@yep-anywhere/shared/transcript/items";
import type { CommentAnchor } from "../lib/commentAnchors";
import type { TimelineEntryDisplayRow } from "../lib/sessionDetail/timeline";
import { ExploredToolGroup } from "./blocks/ExploredToolGroup";
import { RenderItemComponent } from "./RenderItemComponent";
import { AssistantTurnImageGallery } from "./TurnImageGallery";

type UserTimelineDisplayRow = Extract<
  TimelineEntryDisplayRow,
  { kind: "user" }
>;
type AssistantTimelineDisplayRow = Extract<
  TimelineEntryDisplayRow,
  { kind: "assistant" }
>;

interface UserTimelineEntryProps {
  row: UserTimelineDisplayRow;
  isStreaming: boolean;
  sessionProvider?: string;
  latestCorrectablePromptId?: string;
  latestCorrectablePromptContent?: string;
  onCorrectLatestUserMessage?: (messageId: string, content: string) => void;
  onCancelUnconfirmedUserMessage?: (tempId: string) => void;
  onTrimBeforeUserMessage?: (messageId: string) => void;
  onForkBeforeUserMessage?: (messageId: string) => void;
  onForkAfterUserMessage?: (messageId: string) => void;
  onForkAfterSummaryUserMessage?: (messageId: string) => void;
  canForkBeforePrompt: (messageId: string) => boolean;
  forkAfterUserMessageDisabled: boolean;
  noopToggleThinkingExpanded: () => void;
  promptActionsDisabled: boolean;
}

export const UserTimelineEntry = memo(function UserTimelineEntry({
  row,
  isStreaming,
  sessionProvider,
  latestCorrectablePromptId,
  latestCorrectablePromptContent,
  onCorrectLatestUserMessage,
  onCancelUnconfirmedUserMessage,
  onTrimBeforeUserMessage,
  onForkBeforeUserMessage,
  onForkAfterUserMessage,
  onForkAfterSummaryUserMessage,
  canForkBeforePrompt,
  forkAfterUserMessageDisabled,
  noopToggleThinkingExpanded,
  promptActionsDisabled,
}: UserTimelineEntryProps) {
  const { item } = row;
  return (
    <RenderItemComponent
      item={item}
      isStreaming={isStreaming}
      thinkingExpanded={false}
      toggleThinkingExpanded={noopToggleThinkingExpanded}
      sessionProvider={sessionProvider}
      onCorrectUserPrompt={
        row.isLatestCorrectable &&
        latestCorrectablePromptId &&
        latestCorrectablePromptContent !== undefined
          ? () =>
              onCorrectLatestUserMessage?.(
                latestCorrectablePromptId,
                latestCorrectablePromptContent,
              )
          : undefined
      }
      onCancelUnconfirmedUserPrompt={onCancelUnconfirmedUserMessage}
      onTrimBeforeUserPrompt={
        onTrimBeforeUserMessage &&
        row.allowsPromptActions &&
        !promptActionsDisabled
          ? () => onTrimBeforeUserMessage(item.id)
          : undefined
      }
      onForkBeforeUserPrompt={
        onForkBeforeUserMessage &&
        row.allowsPromptActions &&
        !promptActionsDisabled &&
        canForkBeforePrompt(item.id)
          ? () => onForkBeforeUserMessage(item.id)
          : undefined
      }
      onForkAfterUserPrompt={
        onForkAfterUserMessage &&
        row.allowsPromptActions &&
        !promptActionsDisabled
          ? () => onForkAfterUserMessage(item.id)
          : undefined
      }
      onForkAfterSummaryUserPrompt={
        onForkAfterSummaryUserMessage &&
        row.allowsPromptActions &&
        !promptActionsDisabled
          ? () => onForkAfterSummaryUserMessage(item.id)
          : undefined
      }
      forkAfterUserPromptDisabled={forkAfterUserMessageDisabled}
      staleNowMs={row.staleNowMs}
    />
  );
});

interface AssistantTimelineEntryProps {
  row: AssistantTimelineDisplayRow;
  isStreaming: boolean;
  sessionProvider?: string;
  getThinkingItemExpanded: (item: RenderItem) => boolean;
  toggleThinkingItemExpanded: (item: RenderItem) => void;
  noopToggleThinkingExpanded: () => void;
  onTrimBeforeUserMessage?: (messageId: string) => void;
  onForkBeforeUserMessage?: (messageId: string) => void;
  onForkAfterUserMessage?: (messageId: string) => void;
  onForkAfterSummaryUserMessage?: (messageId: string) => void;
  canForkBeforePrompt: (messageId: string) => boolean;
  forkAfterUserMessageDisabled: boolean;
  handleQuoteTextBlock: (anchor: CommentAnchor) => void;
  alwaysShowQuoteCircles: boolean;
  paragraphQuoteCirclesEnabled: boolean;
  onToggleConversationActivity: (itemId: string) => void;
  widerConversationActivityPreviews: boolean;
  collapsedConversationThinkingPreviewSlots: ReadonlySet<ConversationThinkingPreviewSlot>;
  onToggleConversationThinkingPreview: (
    slot: ConversationThinkingPreviewSlot,
  ) => void;
  onDismissConversationThinkingPreview: (
    slot: ConversationThinkingPreviewSlot,
  ) => void;
  promptActionDisabledIds: ReadonlySet<string>;
}

export const AssistantTimelineEntry = memo(function AssistantTimelineEntry({
  row,
  isStreaming,
  sessionProvider,
  getThinkingItemExpanded,
  toggleThinkingItemExpanded,
  noopToggleThinkingExpanded,
  onTrimBeforeUserMessage,
  onForkBeforeUserMessage,
  onForkAfterUserMessage,
  onForkAfterSummaryUserMessage,
  canForkBeforePrompt,
  forkAfterUserMessageDisabled,
  handleQuoteTextBlock,
  alwaysShowQuoteCircles,
  paragraphQuoteCirclesEnabled,
  onToggleConversationActivity,
  widerConversationActivityPreviews,
  collapsedConversationThinkingPreviewSlots,
  onToggleConversationThinkingPreview,
  onDismissConversationThinkingPreview,
  promptActionDisabledIds,
}: AssistantTimelineEntryProps) {
  return (
    <AssistantTurnImageGallery items={row.group.items}>
      {row.rows.map((assistantRow) => {
        if (assistantRow.kind === "explored") {
          return (
            <ExploredToolGroup
              key={assistantRow.id}
              id={assistantRow.id}
              projection={assistantRow.projection}
              sessionProvider={sessionProvider}
              staleNowMs={assistantRow.staleNowMs}
            />
          );
        }

        const { item } = assistantRow;
        return (
          <RenderItemComponent
            key={item.id}
            item={item}
            isStreaming={isStreaming}
            thinkingExpanded={getThinkingItemExpanded(item)}
            toggleThinkingExpanded={
              assistantRow.allowsThinkingToggle
                ? () => toggleThinkingItemExpanded(item)
                : noopToggleThinkingExpanded
            }
            sessionProvider={sessionProvider}
            onTrimBeforeUserPrompt={
              onTrimBeforeUserMessage &&
              assistantRow.allowsPromptActions &&
              !promptActionDisabledIds.has(item.id)
                ? () => onTrimBeforeUserMessage(item.id)
                : undefined
            }
            onForkBeforeUserPrompt={
              onForkBeforeUserMessage &&
              assistantRow.allowsPromptActions &&
              !promptActionDisabledIds.has(item.id) &&
              canForkBeforePrompt(item.id)
                ? () => onForkBeforeUserMessage(item.id)
                : undefined
            }
            onForkAfterUserPrompt={
              onForkAfterUserMessage &&
              assistantRow.allowsPromptActions &&
              !promptActionDisabledIds.has(item.id)
                ? () => onForkAfterUserMessage(item.id)
                : undefined
            }
            onForkAfterSummaryUserPrompt={
              onForkAfterSummaryUserMessage &&
              assistantRow.allowsPromptActions &&
              !promptActionDisabledIds.has(item.id)
                ? () => onForkAfterSummaryUserMessage(item.id)
                : undefined
            }
            forkAfterUserPromptDisabled={forkAfterUserMessageDisabled}
            onQuoteTextBlock={
              assistantRow.allowsTextQuote ? handleQuoteTextBlock : undefined
            }
            alwaysShowQuoteCircle={alwaysShowQuoteCircles}
            paragraphQuoteCirclesEnabled={paragraphQuoteCirclesEnabled}
            staleNowMs={assistantRow.staleNowMs}
            thinkingDurationMs={assistantRow.thinkingDurationMs}
            onToggleConversationActivity={onToggleConversationActivity}
            widerConversationActivityPreviews={
              widerConversationActivityPreviews
            }
            collapsedConversationThinkingPreviewSlots={
              collapsedConversationThinkingPreviewSlots
            }
            onToggleConversationThinkingPreview={
              onToggleConversationThinkingPreview
            }
            onDismissConversationThinkingPreview={
              onDismissConversationThinkingPreview
            }
          />
        );
      })}
    </AssistantTurnImageGallery>
  );
});
