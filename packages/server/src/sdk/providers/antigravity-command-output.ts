import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Enough for the records written since the last look at a busy session. */
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024;

/** A record missing this often will not appear; stop reading for it. */
const LOCATE_ATTEMPTS = 3;

/** `agy` logs whole seconds, and logs a command before announcing it. */
const START_SLACK_MS = 5_000;

const TASK_RECORD =
  /Tool is running as a background task with task id: ([^\s/]+)\/(task-\d+)\nTask Description: ([\s\S]*?)\nTask logs are available at:/;

export interface RunningCommand {
  id: string;
  commandLine: string;
  startedAtMs: number;
}

interface TaskLog {
  path: string;
  size?: number;
  at?: Date;
}

/**
 * When a session's running commands last printed something.
 *
 * `agy` reports a command over ACP only when it starts and when it ends, so
 * output in between is visible only in the log file it keeps for the task.
 * Its transcript names that log beside the full command line. A command whose
 * log cannot be found that way has unknown output, never silence.
 */
export class AntigravityCommandOutput {
  private readonly logs = new Map<string, TaskLog>();
  private readonly attempts = new Map<string, number>();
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
   * The newest output of each command by id; the log's creation time for a
   * command that has printed nothing. Unknown commands are left out.
   */
  async read(
    commands: readonly RunningCommand[],
    now = new Date(),
  ): Promise<Map<string, Date>> {
    const running = new Set(commands.map(({ id }) => id));
    for (const known of [this.logs, this.attempts])
      for (const id of known.keys()) if (!running.has(id)) known.delete(id);
    const unlocated = commands.filter(
      ({ id }) =>
        !this.logs.has(id) && (this.attempts.get(id) ?? 0) < LOCATE_ATTEMPTS,
    );
    if (unlocated.length) await this.locate(unlocated);
    const outputs = new Map<string, Date>();
    for (const [id, log] of this.logs) {
      const info = await stat(log.path).catch(() => undefined);
      if (!info) continue;
      const mtime = new Date(info.mtimeMs);
      if (!log.at || mtime > log.at) log.at = mtime;
      // Windows can hold back a growing file's time until it is closed.
      else if (info.size !== log.size) log.at = now;
      log.size = info.size;
      outputs.set(id, log.at);
    }
    return outputs;
  }

  private async locate(commands: readonly RunningCommand[]): Promise<void> {
    const tasks = (await this.readRecentTasks()).reverse();
    const claimed = new Set([...this.logs.values()].map(({ path }) => path));
    for (const { id, commandLine, startedAtMs } of commands) {
      this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1);
      // The newest: an earlier run of the same command has its own log.
      const task = tasks.find(
        (candidate) =>
          candidate.commandLine === commandLine &&
          candidate.createdAtMs >= startedAtMs - START_SLACK_MS &&
          !claimed.has(candidate.path),
      );
      if (!task) continue;
      claimed.add(task.path);
      this.logs.set(id, { path: task.path });
    }
  }

  private async readRecentTasks() {
    const tasks: {
      path: string;
      commandLine: string;
      createdAtMs: number;
    }[] = [];
    for (const line of (await this.readTranscriptTail()).split("\n")) {
      if (!line.includes("Tool is running as a background task")) continue;
      let record: { content?: unknown; created_at?: unknown };
      try {
        record = JSON.parse(line);
      } catch {
        continue; // The first line of the tail is usually cut off.
      }
      const [, owner, task, commandLine] =
        (typeof record.content === "string" &&
          TASK_RECORD.exec(record.content)) ||
        [];
      const createdAtMs = Date.parse(String(record.created_at));
      if (owner !== this.sessionId || !task || commandLine === undefined)
        continue;
      if (!Number.isFinite(createdAtMs)) continue;
      tasks.push({
        path: join(this.root, "tasks", `${task}.log`),
        commandLine,
        createdAtMs,
      });
    }
    return tasks;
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
