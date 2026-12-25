import {
  isClaudeProviderName,
  isRewindSlashCommand,
  isTurnEffort,
  type ProviderName,
  REWIND_SLASH_COMMANDS,
  SERVER_CAPABILITIES,
  serverHasCapability,
  type SlashCommand,
} from "@yep-anywhere/shared";
import { useMemo } from "react";
import { useI18n } from "../i18n";
import { providerSupportsSessionRewind } from "../lib/sessionRewind";
import {
  CLIENT_SLASH_COMMANDS,
  createClientSlashCommand,
  FILE_VIEW_COMMAND_NAMES,
  normalizeSlashCommandForMatch,
} from "../lib/slashCommands";
import type { useSession } from "./useSession";
import type { useVersion } from "./useVersion";

/**
 * The slash menu for one session page: YA's own commands that apply now,
 * then the provider's, with the checks the send path shares.
 */
export function useSessionSlashCommands({
  live: { status, slashCommands, processState },
  versionInfo,
  effectiveProvider,
  mainComposerForAside,
  supportsBtwAsides,
  syntheticDoneEnabled,
}: {
  live: Pick<
    ReturnType<typeof useSession>,
    "status" | "slashCommands" | "processState"
  >;
  versionInfo: ReturnType<typeof useVersion>["version"];
  effectiveProvider: ProviderName | undefined;
  mainComposerForAside: boolean;
  supportsBtwAsides: boolean;
  syntheticDoneEnabled: boolean;
}) {
  const { t } = useI18n();
  const supportsManualCompact =
    status.owner === "self" &&
    slashCommands.some(
      (command) => normalizeSlashCommandForMatch(command.name) === "compact",
    );
  const manualCompactBlocked =
    effectiveProvider?.startsWith("codex") === true &&
    (processState === "in-turn" || processState === "waiting-input");

  // Inject custom client-side commands alongside SDK-discovered ones.
  // Keep /model last so it stays nearest the slash button in the upward menu.
  const supportsTurnEffort =
    effectiveProvider === "codex" || isClaudeProviderName(effectiveProvider);
  // Same-session rewind commands work on an idle or stopped session as well
  // as a live one, so they are offered whenever the provider supports rewind
  // (topics/session-rewind.md), not only for a live process.
  const supportsRewind = providerSupportsSessionRewind(effectiveProvider);
  // `/v` opens a file without a turn, so it needs no live process; a
  // provider command or skill named `v` or `view` keeps its name
  // (topics/view-command.md).
  const supportsFileViewCommand =
    status.owner !== "external" &&
    serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.projectFileViewCommand.name,
    ) &&
    !slashCommands.some((command) =>
      FILE_VIEW_COMMAND_NAMES.includes(
        normalizeSlashCommandForMatch(command.name),
      ),
    );
  const allSlashCommands = useMemo(() => {
    if (status.owner === "external") {
      return [];
    }

    const orderedCommands: SlashCommand[] =
      status.owner === "self"
        ? CLIENT_SLASH_COMMANDS.filter(
            (command) =>
              command !== "model" &&
              !isRewindSlashCommand(command) &&
              (!isTurnEffort(command) || supportsTurnEffort) &&
              (command !== "btw" || supportsBtwAsides) &&
              (command !== "done" ||
                mainComposerForAside ||
                syntheticDoneEnabled) &&
              (command !== "terminate" || syntheticDoneEnabled),
          ).map(createClientSlashCommand)
        : [];
    if (supportsRewind) {
      for (const command of REWIND_SLASH_COMMANDS) {
        orderedCommands.push(createClientSlashCommand(command));
      }
    }
    if (supportsFileViewCommand) {
      orderedCommands.push(createClientSlashCommand("view"));
    }
    if (supportsManualCompact) {
      const compact = slashCommands.find(
        (command) => normalizeSlashCommandForMatch(command.name) === "compact",
      );
      if (compact) {
        orderedCommands.push(
          manualCompactBlocked
            ? { ...compact, description: t("sessionCompactTurnActive") }
            : compact,
        );
      }
    }

    for (const command of slashCommands) {
      const normalized = normalizeSlashCommandForMatch(command.name);
      const providerModelSkill =
        normalized === "model" && command.invocation?.kind === "skill";
      // YA's same-session /clear deliberately shadows the provider's native
      // /clear on rewind-capable providers (topics/session-rewind.md).
      if (supportsRewind && normalized === "clear") continue;
      if (
        (normalized !== "model" || providerModelSkill) &&
        !orderedCommands.some(
          (candidate) =>
            normalizeSlashCommandForMatch(candidate.name) === normalized &&
            candidate.invocation?.kind === command.invocation?.kind,
        )
      ) {
        orderedCommands.push(command);
      }
    }

    if (status.owner === "self") {
      orderedCommands.push(createClientSlashCommand("model"));
    }

    return orderedCommands;
  }, [
    mainComposerForAside,
    manualCompactBlocked,
    slashCommands,
    status.owner,
    supportsBtwAsides,
    supportsFileViewCommand,
    supportsManualCompact,
    supportsRewind,
    supportsTurnEffort,
    syntheticDoneEnabled,
    t,
  ]);
  return {
    supportsManualCompact,
    manualCompactBlocked,
    supportsTurnEffort,
    supportsRewind,
    supportsFileViewCommand,
    allSlashCommands,
  };
}
