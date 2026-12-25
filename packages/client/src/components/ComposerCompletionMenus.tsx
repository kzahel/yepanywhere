import {
  getCanonicalInvocationToken,
  type SlashCommand,
} from "@yep-anywhere/shared";
import type {
  BangMenuItem,
  useComposerBangCompletion,
} from "../hooks/useComposerBangCompletion";
import type { useComposerSlashCompletion } from "../hooks/useComposerSlashCompletion";
import {
  getSlashCommandMenuParts,
  type SlashCommandArgumentCompletionMatch,
} from "../lib/slashCommands";
import slashStyles from "./SlashCommandButton.module.css";

/** The `!!` completion menu above the message box. */
export function ComposerBangMenu({
  completion: {
    showBangSuggestions,
    bangMenuItems,
    selectedBangIndex,
    setSelectedBangIndex,
  },
  onAccept,
}: {
  completion: ReturnType<typeof useComposerBangCompletion>;
  onAccept: (item: BangMenuItem) => void;
}) {
  if (!showBangSuggestions) return null;
  return (
    <div
      className={`${slashStyles.slashCommandMenu} ${slashStyles.composerSlashCommandMenu} `}
      data-bang-completion-menu=""
      role="menu"
    >
      {bangMenuItems.map((item, index) => (
        <button
          key={`${item.source}:${item.value}`}
          type="button"
          className={`${slashStyles.slashCommandItem}${index === selectedBangIndex ? ` ${slashStyles.active}` : ""}`}
          data-slash-command-item
          data-bang-history-item={item.source === "history" || undefined}
          onMouseEnter={() => setSelectedBangIndex(index)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onAccept(item)}
          role="menuitem"
        >
          <span>{item.value}</span>
        </button>
      ))}
    </div>
  );
}

/** The command and argument-value completion menu above the message box. */
export function ComposerSlashMenu({
  completion: {
    showSlashSuggestions,
    matchingSlashCommands,
    matchingSlashArgumentCompletions,
    selectedSlashIndex,
    setSelectedSlashIndex,
  },
  onSelectCommand,
  onSelectArgument,
}: {
  completion: ReturnType<typeof useComposerSlashCompletion>;
  onSelectCommand: (command: SlashCommand) => void;
  onSelectArgument: (match: SlashCommandArgumentCompletionMatch) => void;
}) {
  if (!showSlashSuggestions) return null;
  return (
    <div
      className={`${slashStyles.slashCommandMenu} ${slashStyles.composerSlashCommandMenu}`}
      role="menu"
    >
      {matchingSlashCommands.map((command, index) => {
        const parts = getSlashCommandMenuParts(command);
        return (
          <button
            key={`${getCanonicalInvocationToken(command)}:${command.invocation?.kind ?? "legacy"}`}
            type="button"
            className={`${slashStyles.slashCommandItem}${index === selectedSlashIndex ? ` ${slashStyles.active}` : ""}`}
            data-slash-command-item
            onMouseEnter={() => setSelectedSlashIndex(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelectCommand(command)}
            role="menuitem"
            aria-label={parts.label}
          >
            <span className={slashStyles.slashCommandCopy}>
              {/* shortcut + rest is one command word split for
                  highlighting; keep it a single inline run so no flex
                  gap lands inside the word. */}
              <span>
                {parts.shortcut && (
                  <strong
                    className={slashStyles.slashCommandShortcut}
                    data-slash-command-shortcut
                  >
                    {parts.shortcut}
                  </strong>
                )}
                {parts.rest}
              </span>
              {(command.description || command.argumentHint) && (
                <span className={slashStyles.slashCommandDetail}>
                  {[command.description, command.argumentHint]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )}
            </span>
          </button>
        );
      })}
      {matchingSlashArgumentCompletions.map((match, offset) => {
        const index = matchingSlashCommands.length + offset;
        const value = match.completion.value.trim();
        const label = `${getCanonicalInvocationToken(match.command)} ${value}`;
        return (
          <button
            key={`${getCanonicalInvocationToken(match.command)}:${value}`}
            type="button"
            className={`${slashStyles.slashCommandItem}${index === selectedSlashIndex ? ` ${slashStyles.active}` : ""}`}
            data-slash-command-item
            onMouseEnter={() => setSelectedSlashIndex(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelectArgument(match)}
            role="menuitem"
            aria-label={label}
          >
            <span className={slashStyles.slashCommandCopy}>
              <span>{label}</span>
              {match.completion.description && (
                <span className={slashStyles.slashCommandDetail}>
                  {match.completion.description}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
