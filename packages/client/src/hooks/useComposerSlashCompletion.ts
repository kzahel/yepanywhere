import {
  commandMatchesInvocationQuery,
  findSkillInvocations,
  findUnrecognizedInvocations,
  getInvocationCompletionQuery,
  getInvocationNames,
  type SlashCommand,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getSlashCommandArgumentCompletionMatches } from "../lib/slashCommands";

type InvocationQuery = NonNullable<
  ReturnType<typeof getInvocationCompletionQuery>
>;

function getInvocationQueryKey(query: InvocationQuery | null): string | null {
  return query
    ? `${query.start}:${query.end}:${query.sigil}:${query.query}`
    : null;
}

/** Commands matching the query, one per name. */
function matchSlashCommands(
  slashCommands: SlashCommand[],
  invocationQuery: InvocationQuery,
): SlashCommand[] {
  const matched = slashCommands.filter((command) =>
    commandMatchesInvocationQuery(command, invocationQuery),
  );
  const preferredByName = new Map<string, SlashCommand>();
  for (const command of matched) {
    const normalizedName = command.name.trim().toLowerCase();
    const existing = preferredByName.get(normalizedName);
    if (
      !existing ||
      (invocationQuery.leading &&
        invocationQuery.sigil === "/" &&
        existing.invocation?.kind === "skill" &&
        command.invocation?.kind !== "skill")
    ) {
      preferredByName.set(normalizedName, command);
    }
  }
  return matched.filter(
    (command) =>
      preferredByName.get(command.name.trim().toLowerCase()) === command,
  );
}

/**
 * The message box's command completion state: the caret the query is read
 * at, the matching commands and argument values, the menu's selection and
 * dismissal, and which skill tokens in the draft are known.
 * `useComposerSlashMenu` acts on it.
 */
export function useComposerSlashCompletion({
  text,
  slashCommands,
  collapsed,
  disabled,
  hasNonTextComposerContent,
}: {
  text: string;
  slashCommands: SlashCommand[];
  collapsed: boolean | undefined;
  disabled: boolean | undefined;
  hasNonTextComposerContent: boolean;
}) {
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(
    null,
  );
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [composerCursor, setComposerCursor] = useState(text.length);

  const invocationQuery = getInvocationCompletionQuery(text, composerCursor);
  const matchingSlashArgumentCompletions = useMemo(
    () =>
      getSlashCommandArgumentCompletionMatches(
        text,
        slashCommands,
        composerCursor,
      ),
    [composerCursor, slashCommands, text],
  );
  const argumentCompletionQuery = matchingSlashArgumentCompletions[0];
  const slashQueryKey = invocationQuery
    ? getInvocationQueryKey(invocationQuery)
    : argumentCompletionQuery
      ? `${argumentCompletionQuery.start}:${argumentCompletionQuery.end}:argument:${argumentCompletionQuery.query}`
      : null;
  const matchingSlashCommands = useMemo(() => {
    if (!invocationQuery || matchingSlashArgumentCompletions.length > 0)
      return [];
    return matchSlashCommands(slashCommands, invocationQuery);
  }, [invocationQuery, slashCommands, matchingSlashArgumentCompletions.length]);
  const hasExactSlashCommand =
    invocationQuery !== null &&
    slashCommands.some((command) =>
      getInvocationNames(command).includes(invocationQuery.query),
    );
  const slashSuggestionCount =
    matchingSlashCommands.length + matchingSlashArgumentCompletions.length;
  const showSlashSuggestions =
    !collapsed &&
    !disabled &&
    (invocationQuery !== null || matchingSlashArgumentCompletions.length > 0) &&
    !hasNonTextComposerContent &&
    (!hasExactSlashCommand ||
      matchingSlashCommands.length > 1 ||
      matchingSlashArgumentCompletions.length > 0) &&
    dismissedSlashQuery !== slashQueryKey &&
    slashSuggestionCount > 0;
  const recognizedSkillTokens = useMemo(
    () =>
      Array.from(
        new Set(
          findSkillInvocations(text, slashCommands)
            .filter(
              (match) => match.command.invocation?.inventoryState === "current",
            )
            .map((match) => match.canonicalToken),
        ),
      ),
    [slashCommands, text],
  );
  const unrecognizedSkillTokens = useMemo(() => {
    if (
      !slashCommands.some(
        (command) =>
          command.invocation?.kind === "skill" &&
          command.invocation.inventoryState === "current",
      )
    ) {
      return [];
    }
    return Array.from(
      new Set(
        findUnrecognizedInvocations(text, slashCommands)
          .filter(
            (candidate) =>
              matchingSlashCommands.length === 0 ||
              invocationQuery === null ||
              candidate.start !== invocationQuery.start,
          )
          .map((candidate) => candidate.token),
      ),
    );
  }, [invocationQuery, matchingSlashCommands.length, slashCommands, text]);
  const slashSelectionResetKey = `${slashQueryKey}\0${slashSuggestionCount}`;

  useEffect(() => {
    void slashSelectionResetKey;
    setSelectedSlashIndex(0);
  }, [slashSelectionResetKey]);

  // An edit that changes the query reopens a menu dismissed for the old one.
  const releaseDismissedSlashQuery = useCallback(
    (nextText: string, nextCursor: number) => {
      const nextSlashQueryKey = getInvocationQueryKey(
        getInvocationCompletionQuery(nextText, nextCursor),
      );
      if (nextSlashQueryKey !== dismissedSlashQuery) {
        setDismissedSlashQuery(null);
      }
    },
    [dismissedSlashQuery],
  );

  return {
    composerCursor,
    setComposerCursor,
    invocationQuery,
    slashQueryKey,
    matchingSlashCommands,
    matchingSlashArgumentCompletions,
    hasExactSlashCommand,
    slashSuggestionCount,
    showSlashSuggestions,
    selectedSlashIndex,
    setSelectedSlashIndex,
    setDismissedSlashQuery,
    releaseDismissedSlashQuery,
    recognizedSkillTokens,
    unrecognizedSkillTokens,
  };
}
