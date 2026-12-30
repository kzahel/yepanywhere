import { attentionInputType } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import type { ProviderName } from "@yep-anywhere/shared";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { useHoverCardSettings } from "../hooks/useHoverCardAppearance";
import { useSessionHoverCardController } from "../hooks/useSessionHoverCardController";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import { formatSessionHoverAge } from "../lib/sessionAge";
import { SessionHoverCard } from "./SessionHoverCard";

export interface SessionHoverCardFallback {
  projectId: string;
  title: string;
  /** Known once the session's row is, when the target does not carry it. */
  provider?: ProviderName;
  model?: string;
}

/**
 * The canonical session preview card for a target outside session lists. The
 * target's carried identity is sufficient for a fallback card; the shared
 * session summary store enriches it with the opening request, recent reply,
 * age, and live status when available.
 */
export function useSessionHoverCard<T extends HTMLElement>({
  sessionId,
  fallback,
  targetRef,
}: {
  sessionId: string;
  fallback: SessionHoverCardFallback;
  targetRef: RefObject<T | null>;
}) {
  const record = useSessionCollectionRecord(sessionId);
  const { showDelayMs, warmShowDelayMs, maxHeightPx } = useHoverCardSettings();
  const {
    anchor,
    hoverCardId,
    clear,
    onPointerEnter,
    onPointerMove,
    onPointerLeave,
  } = useSessionHoverCardController({
    targetRef,
    showDelayMs,
    warmShowDelayMs,
    refreshPreview: {
      projectId: fallback.projectId,
      sessionId,
      lastAgentText: record?.lastAgentText,
      owner: record?.ownership?.owner,
      available: !!record,
    },
  });

  useEffect(() => {
    if (!anchor) return;
    const dismiss = () => clear();
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [anchor, clear]);

  const hasCustomTitle = !!record?.customTitle;
  const prompt =
    (hasCustomTitle
      ? record?.title
      : (record?.initialPrompt ?? record?.fullTitle ?? record?.title)
    )?.trim() || fallback.title;
  const provider = record?.provider ?? fallback.provider;

  return {
    clear,
    handlers: { onPointerEnter, onPointerMove, onPointerLeave },
    card: anchor && (
      <SessionHoverCard
        hoverCardId={hoverCardId}
        anchor={anchor}
        prompt={prompt}
        lastAgentText={record?.lastAgentText}
        provider={provider}
        model={record?.model ?? fallback.model}
        projectName={record?.projectName}
        ageLabel={formatSessionHoverAge(record?.updatedAt, record?.createdAt)}
        status={record?.ownership}
        pendingInputType={record && attentionInputType(record)}
        hasUnread={record?.hasUnread}
        activity={record?.activity}
        maxHeightPx={maxHeightPx}
        onMouseLeave={clear}
      />
    ),
  };
}

export function SessionHoverCardTarget({
  sessionId,
  fallback,
  children,
  className,
}: {
  sessionId: string;
  fallback: SessionHoverCardFallback;
  children: ReactNode;
  className?: string;
}) {
  const targetRef = useRef<HTMLSpanElement>(null);
  const { card, handlers } = useSessionHoverCard({
    sessionId,
    fallback,
    targetRef,
  });
  return (
    <span ref={targetRef} className={className} {...handlers}>
      {children}
      {card}
    </span>
  );
}
