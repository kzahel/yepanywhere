import type { PromptSuggestionMode } from "@yep-anywhere/shared";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import type { SessionModelConfig } from "../lib/sessionModelConfig";
import { resolveSessionPageTitle } from "../lib/sessionTitleHelpers";
import type { useSession } from "./useSession";

/**
 * The session's title, archive, star and prompt-suggestion state as the page
 * shows it: an optimistic local change first, then what the server reported.
 */
export function useSessionLocalMetadata({
  sessionId,
  session,
  initialTitle,
  effectiveModelConfig,
}: {
  sessionId: string;
  session: ReturnType<typeof useSession>["session"];
  initialTitle: string | undefined;
  effectiveModelConfig: SessionModelConfig | null;
}) {
  const { t } = useI18n();
  // Local metadata state (for optimistic updates)
  const [localCustomTitle, setLocalCustomTitle] = useState<string | undefined>(
    undefined,
  );
  const [localIsArchived, setLocalIsArchived] = useState<boolean | undefined>(
    undefined,
  );
  const [localIsStarred, setLocalIsStarred] = useState<boolean | undefined>(
    undefined,
  );
  const [localPromptSuggestionMode, setLocalPromptSuggestionMode] = useState<
    PromptSuggestionMode | undefined
  >(undefined);
  const sessionCollectionRecord = useSessionCollectionRecord(sessionId);

  // Reset local metadata state when sessionId changes
  useEffect(() => {
    void sessionId;
    setLocalCustomTitle(undefined);
    setLocalIsArchived(undefined);
    setLocalIsStarred(undefined);
    setLocalPromptSuggestionMode(undefined);
  }, [sessionId]);

  const { displayTitle, titleTooltip } = resolveSessionPageTitle({
    initialTitle,
    localCustomTitle,
    session,
    untitledTitle: t("sessionUntitled"),
  });
  const isArchived = localIsArchived ?? session?.isArchived ?? false;
  const isStarred = localIsStarred ?? session?.isStarred ?? false;
  // Effective per-session suggestion mode: optimistic local toggle wins, then
  // the live process config, then the persisted session metadata, else off.
  const promptSuggestionMode =
    localPromptSuggestionMode ??
    effectiveModelConfig?.promptSuggestionMode ??
    session?.promptSuggestionMode ??
    "off";
  return {
    sessionCollectionRecord,
    setLocalCustomTitle,
    setLocalIsArchived,
    setLocalIsStarred,
    localPromptSuggestionMode,
    setLocalPromptSuggestionMode,
    displayTitle,
    titleTooltip,
    isArchived,
    isStarred,
    promptSuggestionMode,
  };
}
