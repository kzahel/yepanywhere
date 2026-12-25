import type { AgentActivity } from "../hooks/useFileActivity";
import {
  getBtwAsideSessionDisplayTitle,
  isBtwAsideSession,
} from "./btwAsideSessions";

/** Which title a session row shows, and the fuller text its tooltip offers. */
export function describeSessionRowTitle({
  localTitle,
  title,
  fullTitle,
  initialPrompt,
  hasCustomTitle,
  messageCount,
  activity,
  parentSessionId,
  parentSessionKind,
}: {
  /** A rename made here that the row's data does not carry yet. */
  localTitle: string | undefined;
  title: string | null;
  fullTitle: string | null | undefined;
  initialPrompt: string | null | undefined;
  hasCustomTitle: boolean;
  messageCount: number | undefined;
  activity: AgentActivity | undefined;
  parentSessionId: string | undefined;
  parentSessionKind: "btw-aside" | undefined;
}) {
  // Detect brand new sessions that haven't received a title yet
  // Use messageCount === 0, or if messageCount is unknown but session is actively running
  const isNewSession =
    !localTitle &&
    !title &&
    (messageCount === 0 || (messageCount == null && activity === "in-turn"));
  const displayTitle =
    localTitle ?? title ?? (isNewSession ? "New session" : "Untitled session");
  const isBtwAside = isBtwAsideSession({
    parentSessionId,
    parentSessionKind,
    title: displayTitle,
    fullTitle,
  });
  const visibleTitle = isBtwAside
    ? getBtwAsideSessionDisplayTitle(displayTitle)
    : displayTitle;

  if (localTitle || hasCustomTitle) {
    return {
      isNewSession,
      displayTitle,
      isBtwAside,
      visibleTitle,
      titleTooltip: displayTitle,
      omittedTitle: null,
      hoverPrompt: displayTitle.trim(),
    };
  }
  return {
    isNewSession,
    displayTitle,
    isBtwAside,
    visibleTitle,
    titleTooltip: fullTitle || displayTitle,
    omittedTitle: fullTitle && fullTitle !== displayTitle ? fullTitle : null,
    hoverPrompt: (initialPrompt || fullTitle || displayTitle || "").trim(),
  };
}
