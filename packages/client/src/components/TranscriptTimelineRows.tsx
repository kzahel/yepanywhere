import { type ComponentProps, Fragment } from "react";
import type { TranscriptRenderWindow } from "../hooks/useTranscriptRenderWindow";
import type { RenderTurnGroup } from "../lib/sessionDetail/renderItems";
import type { TimelineEntryDisplayRow } from "../lib/sessionDetail/timeline";
import { BtwAsideTimelineCard } from "./BtwAsideTimelineCard";
import type { BtwAsideTimelineItem } from "./chunkedTimelinePrepend";
import { RenderItemComponent } from "./RenderItemComponent";
import {
  AssistantTimelineEntry,
  UserTimelineEntry,
} from "./TranscriptTimelineEntries";

const TRANSCRIPT_RENDER_MARKER_STYLE = {
  display: "block",
  height: 0,
  overflow: "hidden",
  pointerEvents: "none",
} as const;

type AssistantEntryProps = ComponentProps<typeof AssistantTimelineEntry>;
type RenderItemProps = ComponentProps<typeof RenderItemComponent>;
type UserEntryProps = ComponentProps<typeof UserTimelineEntry>;

interface TranscriptTimelineRowsProps
  extends Omit<
      AssistantEntryProps,
      "row" | "sessionProvider" | "promptActionDisabledIds"
    >,
    Pick<
      UserEntryProps,
      "onCorrectLatestUserMessage" | "onCancelUnconfirmedUserMessage"
    >,
    Pick<
      RenderItemProps,
      | "getForkSummaryTargetHref"
      | "onCancelForkSummary"
      | "onToggleForkSummaryAutoOpen"
      | "onFollowForkSummary"
      | "bangCommandHandlers"
    > {
  transcriptRenderWindow: TranscriptRenderWindow<
    TimelineEntryDisplayRow<RenderTurnGroup, BtwAsideTimelineItem>
  >;
  provider?: string;
  latestCorrectablePrompt: { id: string; content: string } | null;
  /** Rows shown only for a search in unloaded history; no prompt actions. */
  historySearchRenderIds: ReadonlySet<string>;
  onFocusBtwAside?: (asideId: string) => void;
  onDoneBtwAside?: () => void;
  onStopBtwAside?: (asideId: string) => void;
  onToggleBtwAsideExpanded?: (asideId: string) => void;
  onTransferBtwAsideTurn?: (text: string) => void;
}

/**
 * The mounted transcript rows, with the spacers and measured markers the
 * render window places around them. Rows are keyed here, inside the message
 * list element, so a row keeps its DOM node while the window moves.
 */
export function TranscriptTimelineRows({
  transcriptRenderWindow,
  provider,
  isStreaming,
  latestCorrectablePrompt,
  historySearchRenderIds,
  onFocusBtwAside,
  onDoneBtwAside,
  onStopBtwAside,
  onToggleBtwAsideExpanded,
  onTransferBtwAsideTurn,
  getForkSummaryTargetHref,
  onCancelForkSummary,
  onToggleForkSummaryAutoOpen,
  onFollowForkSummary,
  bangCommandHandlers,
  onCorrectLatestUserMessage,
  onCancelUnconfirmedUserMessage,
  onTrimBeforeUserMessage,
  onForkBeforeUserMessage,
  onForkAfterUserMessage,
  onForkAfterSummaryUserMessage,
  canForkBeforePrompt,
  forkAfterUserMessageDisabled,
  getThinkingItemExpanded,
  toggleThinkingItemExpanded,
  noopToggleThinkingExpanded,
  handleQuoteTextBlock,
  alwaysShowQuoteCircles,
  paragraphQuoteCirclesEnabled,
  widerConversationActivityPreviews,
  collapsedConversationThinkingPreviewSlots,
  onToggleConversationActivity,
  onToggleConversationThinkingPreview,
  onDismissConversationThinkingPreview,
}: TranscriptTimelineRowsProps) {
  return (
    <>
      {transcriptRenderWindow.active && (
        <span
          ref={transcriptRenderWindow.registerListStart}
          aria-hidden="true"
          data-transcript-render-boundary="start"
          style={TRANSCRIPT_RENDER_MARKER_STYLE}
        />
      )}
      {transcriptRenderWindow.beforeHeightPx > 0 && (
        <div
          aria-hidden="true"
          data-transcript-render-spacer="before"
          style={{ height: transcriptRenderWindow.beforeHeightPx }}
        />
      )}
      {transcriptRenderWindow.rows.map((timelineRow) => {
        const renderedRow = (() => {
          if (timelineRow.kind === "btw") {
            return (
              <BtwAsideTimelineCard
                key={timelineRow.key}
                aside={timelineRow.aside}
                onFocus={onFocusBtwAside}
                onDone={onDoneBtwAside}
                onStop={onStopBtwAside}
                onToggleExpanded={onToggleBtwAsideExpanded}
                onTransferTurn={onTransferBtwAsideTurn}
              />
            );
          }

          if (timelineRow.kind === "empty") {
            return null;
          }

          if (timelineRow.kind === "standalone") {
            const { item } = timelineRow;
            return (
              <RenderItemComponent
                key={timelineRow.key}
                item={item}
                isStreaming={isStreaming}
                thinkingExpanded={false}
                toggleThinkingExpanded={noopToggleThinkingExpanded}
                sessionProvider={provider}
                getForkSummaryTargetHref={getForkSummaryTargetHref}
                onCancelForkSummary={onCancelForkSummary}
                onToggleForkSummaryAutoOpen={onToggleForkSummaryAutoOpen}
                onFollowForkSummary={onFollowForkSummary}
                bangCommandHandlers={bangCommandHandlers}
              />
            );
          }

          if (timelineRow.kind === "user") {
            return (
              <UserTimelineEntry
                key={timelineRow.key}
                row={timelineRow}
                isStreaming={isStreaming}
                sessionProvider={provider}
                latestCorrectablePromptId={latestCorrectablePrompt?.id}
                latestCorrectablePromptContent={
                  latestCorrectablePrompt?.content
                }
                onCorrectLatestUserMessage={onCorrectLatestUserMessage}
                onCancelUnconfirmedUserMessage={onCancelUnconfirmedUserMessage}
                onTrimBeforeUserMessage={onTrimBeforeUserMessage}
                onForkBeforeUserMessage={onForkBeforeUserMessage}
                onForkAfterUserMessage={onForkAfterUserMessage}
                onForkAfterSummaryUserMessage={onForkAfterSummaryUserMessage}
                canForkBeforePrompt={canForkBeforePrompt}
                forkAfterUserMessageDisabled={forkAfterUserMessageDisabled}
                noopToggleThinkingExpanded={noopToggleThinkingExpanded}
                promptActionsDisabled={historySearchRenderIds.has(
                  timelineRow.item.id,
                )}
              />
            );
          }

          return (
            <AssistantTimelineEntry
              key={timelineRow.key}
              row={timelineRow}
              isStreaming={isStreaming}
              sessionProvider={provider}
              getThinkingItemExpanded={getThinkingItemExpanded}
              toggleThinkingItemExpanded={toggleThinkingItemExpanded}
              noopToggleThinkingExpanded={noopToggleThinkingExpanded}
              onTrimBeforeUserMessage={onTrimBeforeUserMessage}
              onForkBeforeUserMessage={onForkBeforeUserMessage}
              onForkAfterUserMessage={onForkAfterUserMessage}
              onForkAfterSummaryUserMessage={onForkAfterSummaryUserMessage}
              canForkBeforePrompt={canForkBeforePrompt}
              forkAfterUserMessageDisabled={forkAfterUserMessageDisabled}
              handleQuoteTextBlock={handleQuoteTextBlock}
              alwaysShowQuoteCircles={alwaysShowQuoteCircles}
              paragraphQuoteCirclesEnabled={paragraphQuoteCirclesEnabled}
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
              promptActionDisabledIds={historySearchRenderIds}
            />
          );
        })();
        if (!transcriptRenderWindow.active) {
          return renderedRow;
        }
        const spacerBefore = transcriptRenderWindow.getRowSpacerBefore(
          timelineRow.key,
        );
        return (
          <Fragment key={timelineRow.key}>
            {spacerBefore > 0 && (
              <div
                aria-hidden="true"
                data-transcript-render-spacer="between"
                style={{ height: spacerBefore }}
              />
            )}
            <span
              ref={(element) =>
                transcriptRenderWindow.registerRowStart(
                  timelineRow.key,
                  element,
                )
              }
              aria-hidden="true"
              data-transcript-render-boundary="row-start"
              style={TRANSCRIPT_RENDER_MARKER_STYLE}
            />
            {renderedRow}
            <span
              ref={(element) =>
                transcriptRenderWindow.registerRowEnd(timelineRow.key, element)
              }
              aria-hidden="true"
              data-transcript-render-boundary="row-end"
              style={TRANSCRIPT_RENDER_MARKER_STYLE}
            />
          </Fragment>
        );
      })}
      {transcriptRenderWindow.afterHeightPx > 0 && (
        <div
          aria-hidden="true"
          data-transcript-render-spacer="after"
          style={{ height: transcriptRenderWindow.afterHeightPx }}
        />
      )}
    </>
  );
}
