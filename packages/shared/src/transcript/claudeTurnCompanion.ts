/**
 * A user row that Claude Code writes beside a task notification when that
 * starts a turn. It holds reminders for the model; nobody typed it.
 */
export function isClaudeTurnCompanion(entry: {
  type?: unknown;
  isMeta?: unknown;
  turnCompanion?: unknown;
}): boolean {
  return entry.isMeta === true && entry.turnCompanion === true;
}
