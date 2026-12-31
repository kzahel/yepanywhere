import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIdleSweeps } from "../../../src/lib/processIdleSweep.js";
import { AntigravityBackground } from "../../../src/sdk/providers/antigravity-background.js";
import { AntigravityCommandOutput } from "../../../src/sdk/providers/antigravity-command-output.js";
import { AntigravityRuntime } from "../../../src/sdk/providers/antigravity-runtime.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const MINUTE = 60_000;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agy-stuck-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("Antigravity non-interactive environment", () => {
  it("fills in defaults and keeps what the operator or launch set", async () => {
    const seen = join(dir, "env.json");
    const peer = join(dir, "peer.mjs");
    await writeFile(
      peer,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));
process.stdin.on("data", (chunk) => {
  const { id } = JSON.parse(String(chunk));
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { agentInfo: { version: "1.6.7" } } }));
});`,
    );
    for (const name of [
      "GIT_TERMINAL_PROMPT",
      "PIP_NO_INPUT",
      "SSH_ASKPASS_REQUIRE",
      "NPM_CONFIG_YES",
      "CI",
    ])
      vi.stubEnv(name, undefined);
    vi.stubEnv("GH_PROMPT_DISABLED", "");
    vi.stubEnv("npm_config_yes", "false");
    const runtime = new AntigravityRuntime();
    try {
      await runtime.connect(process.execPath, dir, [peer], {
        DEBIAN_FRONTEND: "readline",
      });
    } finally {
      await runtime.close();
    }
    const env = JSON.parse(await readFile(seen, "utf8"));
    expect(env).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      PIP_NO_INPUT: "1",
      SSH_ASKPASS_REQUIRE: "never",
      DEBIAN_FRONTEND: "readline",
      GH_PROMPT_DISABLED: "",
    });
    // npm reads both spellings as one setting.
    const npmYes = Object.keys(env).filter((name) =>
      /^npm_config_yes$/i.test(name),
    );
    expect(npmYes.map((name) => env[name])).toEqual(["false"]);
    expect(env.CI).toBeUndefined();
  });
});

describe("Antigravity command output", () => {
  const generated = () => join(dir, "brain", SESSION, ".system_generated");
  const log = (step: number) => join(generated(), "tasks", `task-${step}.log`);

  /** What `agy` leaves on disk when it sends a command to the background. */
  async function backgrounded(step: number, command: string, at: Date) {
    await writeFile(log(step), "");
    await utimes(log(step), at, at);
    await appendFile(
      join(generated(), "logs", "transcript_full.jsonl"),
      `${JSON.stringify({
        step_index: step,
        status: "RUNNING",
        created_at: at.toISOString(),
        content: `Tool is running as a background task with task id: ${SESSION}/task-${step}\nTask Description: ${command}\nTask logs are available at: file://${log(step)}\nDO NOTHING ELSE.`,
      })}\n`,
    );
  }

  function start(
    background: AntigravityBackground,
    id: string,
    rawInput: Record<string, unknown>,
  ) {
    background.observe(
      {
        sessionUpdate: "tool_call",
        toolCallId: id,
        name: "run_command",
        kind: "execute",
        status: "in_progress",
        title: String(rawInput.CommandLine),
        rawInput,
      },
      true,
    );
  }

  let now: number;
  let changed: ReturnType<typeof vi.fn<() => void>>;
  let background: AntigravityBackground;
  beforeEach(async () => {
    await mkdir(join(generated(), "tasks"), { recursive: true });
    await mkdir(join(generated(), "logs"), { recursive: true });
    now = Date.now();
    changed = vi.fn<() => void>();
    background = new AntigravityBackground(changed);
    background.watchCommandOutput(
      new AntigravityCommandOutput(join(dir, "conversations"), SESSION),
    );
  });
  afterEach(() => background.clear());

  const waits = () => background.snapshot().foregroundWaits ?? [];
  /** Run the sweep as of `at` and wait for what it reads. */
  async function sweep(at: number) {
    runIdleSweeps(at);
    await (background as unknown as { readingOutput?: Promise<void> })
      .readingOutput;
  }

  it("tells a silent command from a printing one and keeps both retained", async () => {
    const at = new Date(now);
    const silent = "sleep 600 &&\n  echo 'done'";
    start(background, "silent", { CommandLine: silent });
    start(background, "chatty", {
      CommandLine: "make",
      NotificationTimeoutSeconds: 300,
    });
    await backgrounded(2, silent, at);
    await backgrounded(3, "make", at);
    expect(waits().map((item) => item.notificationTimeoutSeconds)).toEqual([
      null,
      300,
    ]);
    changed.mockClear();
    const retainedAt = background.snapshot().lastUpdatedAt;

    await sweep(now + MINUTE / 4);
    expect(waits().every((item) => !item.lastProgressAt)).toBe(true);

    const printedAt = new Date(now + MINUTE);
    await writeFile(log(3), "building\n");
    await utimes(log(3), printedAt, printedAt);
    await sweep(now + 2 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([
      at.toISOString(),
      printedAt.toISOString(),
    ]);
    expect(changed).toHaveBeenCalledTimes(1);

    // Output is not a change of the retained work itself.
    expect(background.snapshot().lastUpdatedAt).toBe(retainedAt);

    // Nothing new was printed, so nothing is published.
    await sweep(now + 3 * MINUTE);
    expect(changed).toHaveBeenCalledTimes(1);

    background.foregroundSettled();
    const snapshot = background.snapshot();
    expect(snapshot.retained).toBe(true);
    expect(snapshot.backgroundWork).toHaveLength(2);
  });

  it("follows the current run of a repeated command", async () => {
    start(background, "first", { CommandLine: "make" });
    await backgrounded(2, "make", new Date(now));
    background.observe(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "first",
        status: "completed",
      },
      true,
    );
    start(background, "second", { CommandLine: "make" });
    const secondAt = new Date(now + 1_000);
    await backgrounded(7, "make", secondAt);
    await sweep(now + 2 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([
      secondAt.toISOString(),
    ]);
  });

  it("claims nothing about a daemon or a command it cannot match", async () => {
    start(background, "daemon", { CommandLine: "serve", IsDaemon: true });
    start(background, "unlogged", { CommandLine: "sleep 600" });
    await backgrounded(2, "serve", new Date(now));
    changed.mockClear();
    await sweep(now + 2 * MINUTE);
    const [daemon, unlogged] = waits();
    expect(daemon).not.toHaveProperty("notificationTimeoutSeconds");
    expect(daemon).not.toHaveProperty("lastProgressAt");
    expect(unlogged).toMatchObject({ notificationTimeoutSeconds: null });
    expect(unlogged).not.toHaveProperty("lastProgressAt");
    expect(changed).not.toHaveBeenCalled();
  });
});
