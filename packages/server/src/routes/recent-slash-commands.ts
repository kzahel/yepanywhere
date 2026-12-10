import type { Process } from "../supervisor/Process.js";

type Commands = Awaited<ReturnType<Process["supportedCommands"]>>;

const RECENT_COMMANDS_MAX_AGE_MS = 10_000;

const recent = new WeakMap<
  Process,
  { at: number; commands: Commands; refreshing: boolean }
>();

/**
 * A process's command inventory for a polled read.
 *
 * `supportedCommands` asks the provider, which for Codex is a skills refresh
 * and a goal lookup taking about a second, and every open tab's session read
 * repeated it. After the first answer a read returns the last inventory at
 * once and refreshes an aged one behind it, so a change reaches the reader one
 * poll later. Reads that act on the inventory keep calling the process.
 */
export async function recentSupportedCommands(
  process: Process,
): Promise<Commands> {
  const known = recent.get(process);
  if (!known) {
    const commands = await process.supportedCommands();
    recent.set(process, { at: Date.now(), commands, refreshing: false });
    return commands;
  }
  if (
    !known.refreshing &&
    Date.now() - known.at >= RECENT_COMMANDS_MAX_AGE_MS
  ) {
    known.refreshing = true;
    void process
      .supportedCommands()
      .then((commands) => {
        known.commands = commands;
        known.at = Date.now();
      })
      // The last inventory stands; the next aged read asks again.
      .catch(() => {})
      .finally(() => {
        known.refreshing = false;
      });
  }
  return known.commands;
}
