import type { Stats } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Shorter commands end before anyone would ask whether they are stuck. */
const OBSERVED_COMMAND_AGE_MS = 30_000;

/** Enough for the records written since the last look at a busy session. */
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024;

/** A record missing this often will not appear; stop reading for it. */
const LOCATE_ATTEMPTS = 3;

/** Nearby whole-second step times can still make a rerun ambiguous. */
const ALLOCATION_SLACK_MS = 2_000;

/** `WaitMsBeforeAsync` is at most 10 s; a background record lands soon after. */
const BACKGROUND_WINDOW_MS = 20_000;

/** Bound remembered retired log paths per session. */
const MAX_RETIRED_LOGS = 512;

/** Greedy, because a command line may itself contain the closing words. */
const TASK_STARTED =
  /Tool is running as a background task with task id: ([^\s/]+)\/(task-\d+)\nTask Description: ([\s\S]*)\nTask logs are available at: file:\/\//;

const TASK_ENDED =
  /Task id "([^"/]+)\/(task-\d+)" (?:finished|was canceled) with result/g;

/** One running command; the object itself is its identity across reads. */
export interface RunningCommand {
  readonly commandLine: string;
  readonly startedAtMs: number;
}

interface TaskLog {
  path: string;
  size?: number;
  atMs?: number;
}

function logBornInWindow(
  info: Stats,
  allocatedAtMs: number,
  startMs: number,
  deadlineMs: number,
): boolean {
  const { birthtimeMs, ctimeMs, mtimeMs, size } = info;
  // Node can substitute ctime on Unix filesystems without a birth time.
  // An empty, untouched task log also has equal timestamps.
  const hasBirthTime =
    birthtimeMs > 0 &&
    (process.platform === "win32" ||
      birthtimeMs < ctimeMs ||
      (size === 0 && birthtimeMs === mtimeMs));
  // Without birth time, allocation and last write must bracket creation
  // inside the window. A recent write alone cannot identify a new log.
  return hasBirthTime
    ? birthtimeMs >= startMs && birthtimeMs <= deadlineMs
    : allocatedAtMs >= startMs &&
        mtimeMs >= allocatedAtMs &&
        mtimeMs <= deadlineMs;
}

/**
 * When a session's running commands last printed something.
 *
 * `agy` reports a command over ACP only when it starts and when it ends, so
 * output in between is visible only in the log file it keeps for the task.
 * Its transcript names that log beside the full command line. A command whose
 * log is not certain has unknown output, never silence.
 */
export class AntigravityCommandOutput {
  private readonly logs = new Map<RunningCommand, TaskLog>();
  private readonly attempts = new Map<RunningCommand, number>();
  private readonly retired = new Set<string>();
  private readonly root: string;

  constructor(
    storageScope: string,
    private readonly sessionId: string,
  ) {
    this.root = join(
      dirname(storageScope),
      "brain",
      sessionId,
      ".system_generated",
    );
  }

  /**
   * The newest output of each command; the log's creation time for one that
   * has printed nothing. Commands with unknown output are left out. `running`
   * names every running command, so that ones too young to look up still count
   * as claimants of a log.
   */
  async read(
    running: readonly RunningCommand[],
    nowMs: number,
  ): Promise<Map<RunningCommand, Date>> {
    const current = new Set(running);
    for (const [command, log] of this.logs) {
      if (current.has(command)) continue;
      this.retired.add(log.path);
      if (this.retired.size > MAX_RETIRED_LOGS) {
        const oldest = this.retired.values().next().value;
        if (oldest !== undefined) this.retired.delete(oldest);
      }
      this.logs.delete(command);
    }
    for (const command of this.attempts.keys())
      if (!current.has(command)) this.attempts.delete(command);
    await this.locate(running, nowMs);
    const outputs = new Map<RunningCommand, Date>();
    for (const [command, log] of this.logs) {
      const info = await stat(log.path).catch(() => undefined);
      if (!info) {
        // Whatever it said is no longer evidence.
        log.size = log.atMs = undefined;
        continue;
      }
      if (log.atMs === undefined || info.mtimeMs > log.atMs)
        log.atMs = info.mtimeMs;
      // Windows can hold back a growing file's time until it is closed.
      else if (log.size !== undefined && info.size > log.size) log.atMs = nowMs;
      log.size = info.size;
      outputs.set(command, new Date(log.atMs));
    }
    return outputs;
  }

  /**
   * Match commands to logs by command line and start time. `agy` gives no id
   * shared by both, so two running commands or two unended tasks with the same
   * command line cannot be told apart, and neither is matched.
   */
  private async locate(
    running: readonly RunningCommand[],
    nowMs: number,
  ): Promise<void> {
    const unlocated = running.filter((command) => !this.logs.has(command));
    const due = unlocated.filter(
      (command) =>
        nowMs - command.startedAtMs >= OBSERVED_COMMAND_AGE_MS &&
        (this.attempts.get(command) ?? 0) < LOCATE_ATTEMPTS,
    );
    if (!due.length) return;
    const claimed = new Set([
      ...this.retired,
      ...[...this.logs.values()].map(({ path }) => path),
    ]);
    const tasks = (await this.readRunningTasks()).filter(
      ({ path }) => !claimed.has(path),
    );
    for (const command of due) {
      this.attempts.set(command, (this.attempts.get(command) ?? 0) + 1);
      const { startedAtMs } = command;
      const claimants = unlocated.filter(
        ({ commandLine }) => commandLine === command.commandLine,
      );
      if (claimants.length !== 1) continue;
      const deadlineMs = startedAtMs + BACKGROUND_WINDOW_MS;
      const candidates: { path: string; inWindow: boolean }[] = [];
      for (const { path, commandLine, createdAtMs } of tasks) {
        if (commandLine !== command.commandLine || createdAtMs > deadlineMs)
          continue;
        // `agy` timestamps the step when it is allocated, potentially well
        // before execution. It creates the file when the command backgrounds.
        const info = await stat(path).catch(() => undefined);
        const inWindow =
          !!info && logBornInWindow(info, createdAtMs, startedAtMs, deadlineMs);
        if (inWindow || createdAtMs >= startedAtMs - ALLOCATION_SLACK_MS)
          candidates.push({ path, inWindow });
      }
      const [task, ...others] = candidates;
      if (task?.inWindow && !others.length)
        this.logs.set(command, { path: task.path });
    }
  }

  /** Tasks the transcript's tail says were started and not that they ended. */
  private async readRunningTasks() {
    const tasks = new Map<
      string,
      { path: string; commandLine: string; createdAtMs: number }
    >();
    for (const line of (await this.readTranscriptTail()).split("\n")) {
      const starts = line.includes("Tool is running as a background task");
      if (!starts && !line.includes("Task id ")) continue;
      let record: { type?: unknown; content?: unknown; created_at?: unknown };
      try {
        record = JSON.parse(line);
      } catch {
        continue; // The first line of the tail is usually cut off.
      }
      const { content } = record;
      if (typeof content !== "string") continue;
      if (record.type === "SYSTEM_MESSAGE") {
        for (const [, owner, task] of content.matchAll(TASK_ENDED))
          if (owner === this.sessionId && task) tasks.delete(task);
        continue;
      }
      const [, owner, task, commandLine] = TASK_STARTED.exec(content) ?? [];
      const createdAtMs = Date.parse(String(record.created_at));
      if (owner !== this.sessionId || !task || commandLine === undefined)
        continue;
      if (!Number.isFinite(createdAtMs)) continue;
      const path = join(this.root, "tasks", `${task}.log`);
      tasks.set(task, { path, commandLine, createdAtMs });
    }
    return [...tasks.values()];
  }

  private async readTranscriptTail(): Promise<string> {
    const path = join(this.root, "logs", "transcript_full.jsonl");
    const handle = await open(path, "r").catch(() => undefined);
    if (!handle) return "";
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      return buffer.toString("utf8", 0, bytesRead);
    } catch {
      return "";
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
