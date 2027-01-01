import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIdleSweeps } from "../../../src/lib/processIdleSweep.js";
import { AntigravityBackground } from "../../../src/sdk/providers/antigravity-background.js";
import { AntigravityCommandOutput } from "../../../src/sdk/providers/antigravity-command-output.js";
import { applyNoninteractiveDefaults } from "../../../src/sdk/providers/noninteractive-env.js";
import { AntigravityRuntime } from "../../../src/sdk/providers/antigravity-runtime.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const MINUTE = 60_000;

// utimes sets the output time, but cannot set the file's creation time.
const logBirthTimes = vi.hoisted(
  () => new Map<string, { birthtimeMs: number; ctimeMs: number }>(),
);
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    stat: async (...args: Parameters<typeof fs.stat>) =>
      Object.assign(await fs.stat(...args), logBirthTimes.get(String(args[0]))),
  };
});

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
    vi.stubEnv("npm_config_yes", "true");
    const runtime = new AntigravityRuntime();
    try {
      await runtime.connect(process.execPath, dir, [peer], {
        DEBIAN_FRONTEND: "readline",
        PIP_NO_INPUT: undefined,
      });
    } finally {
      await runtime.close();
    }
    const env = JSON.parse(await readFile(seen, "utf8"));
    expect(env).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      SSH_ASKPASS_REQUIRE: "never",
      DEBIAN_FRONTEND: "readline",
      GH_PROMPT_DISABLED: "",
    });
    // The launch removed it, so the default must not bring it back.
    expect(env).not.toHaveProperty("PIP_NO_INPUT");
    // npm reads both spellings as one setting.
    const npmYes = Object.keys(env).filter((name) =>
      /^npm_config_yes$/i.test(name),
    );
    expect(npmYes.map((name) => env[name])).toEqual(["true"]);
    expect(env.CI).toBeUndefined();
  });

  it("never answers yes to a package install", () => {
    const env: NodeJS.ProcessEnv = {};
    applyNoninteractiveDefaults(env);
    expect(env.NPM_CONFIG_YES).toBe("false");
  });

  it("ignores case only where the reader of the name does", () => {
    const linux: NodeJS.ProcessEnv = { git_terminal_prompt: "1" };
    applyNoninteractiveDefaults(linux, {}, "linux");
    expect(linux.GIT_TERMINAL_PROMPT).toBe("0");
    const windows: NodeJS.ProcessEnv = { git_terminal_prompt: "1" };
    applyNoninteractiveDefaults(windows, { Pip_No_Input: undefined }, "win32");
    expect(windows).not.toHaveProperty("GIT_TERMINAL_PROMPT");
    expect(windows).not.toHaveProperty("PIP_NO_INPUT");
  });
});

describe("Antigravity command output", () => {
  const generated = () => join(dir, "brain", SESSION, ".system_generated");
  const log = (step: number) => join(generated(), "tasks", `task-${step}.log`);

  /** What `agy` leaves on disk when it sends a command to the background. */
  async function backgrounded(
    step: number,
    command: string,
    at: Date,
    allocatedAt = at,
  ) {
    await writeFile(log(step), "");
    await utimes(log(step), at, at);
    logBirthTimes.set(log(step), {
      birthtimeMs: at.getTime(),
      ctimeMs: at.getTime(),
    });
    await appendFile(
      join(generated(), "logs", "transcript_full.jsonl"),
      `${JSON.stringify({
        step_index: step,
        status: "RUNNING",
        created_at: allocatedAt.toISOString(),
        content: `Tool is running as a background task with task id: ${SESSION}/task-${step}\nTask Description: ${command}\nTask logs are available at: file://${log(step)}\nDO NOTHING ELSE.`,
      })}\n`,
    );
  }

  async function ended(step: number) {
    await appendFile(
      join(generated(), "logs", "transcript_full.jsonl"),
      `${JSON.stringify({
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `[Message] content=Task id "${SESSION}/task-${step}" finished with result:\nDuration: 1s`,
      })}\n`,
    );
  }

  function finish(id: string) {
    background.observe(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
      },
      true,
    );
  }

  async function printed(step: number, text: string, at: Date) {
    await writeFile(log(step), text);
    await utimes(log(step), at, at);
    const timestamps = logBirthTimes.get(log(step));
    if (timestamps) timestamps.ctimeMs = at.getTime();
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
  let output: AntigravityCommandOutput;
  beforeEach(async () => {
    await mkdir(join(generated(), "tasks"), { recursive: true });
    await mkdir(join(generated(), "logs"), { recursive: true });
    // Node 22's utimes can store a fractional second 1 ms early.
    now = Math.floor(Date.now() / 1000) * 1000;
    vi.useFakeTimers({ toFake: ["Date"], now });
    changed = vi.fn<() => void>();
    background = new AntigravityBackground(changed);
    output = new AntigravityCommandOutput(join(dir, "conversations"), SESSION);
    background.watchCommandOutput(output);
  });
  afterEach(() => {
    background.clear();
    logBirthTimes.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const waits = () => background.snapshot().foregroundWaits ?? [];
  /** Run the sweep as of `at` and wait for what it reads. */
  async function sweep(at: number) {
    runIdleSweeps(at);
    await (background as unknown as { samplingOutput?: Promise<void> })
      .samplingOutput;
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
    await printed(3, "building\n", printedAt);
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

  it("never swaps the logs of identical commands that run together", async () => {
    start(background, "earlier", { CommandLine: "make" });
    vi.setSystemTime(now + 1_000);
    start(background, "later", { CommandLine: "make" });
    await backgrounded(2, "make", new Date(now));
    // At this sweep only the earlier command is old enough to look up.
    await sweep(now + 30_500);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([
      undefined,
      undefined,
    ]);
    await backgrounded(3, "make", new Date(now + 1_000));
    await printed(3, "building\n", new Date(now + 90_000));
    await sweep(now + 2 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([
      undefined,
      undefined,
    ]);
    // Even alone, the earlier command could own either log.
    finish("later");
    await sweep(now + 3 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([undefined]);
  });

  it("matches a rerun only once the earlier run is known to have ended", async () => {
    start(background, "first", { CommandLine: "make" });
    await backgrounded(2, "make", new Date(now));
    finish("first");
    vi.setSystemTime(now + 500);
    start(background, "second", { CommandLine: "make" });
    const secondAt = new Date(now + 1_000);
    await backgrounded(7, "make", secondAt);
    await sweep(now + 2 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([undefined]);
    await ended(2);
    await sweep(now + 3 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([
      secondAt.toISOString(),
    ]);
  });

  it("never re-claims a retired log or claims a much later run's log", async () => {
    start(background, "first", { CommandLine: "make" });
    const firstAt = new Date(now + 1_500);
    await backgrounded(2, "make", firstAt);
    await sweep(now + MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([
      firstAt.toISOString(),
    ]);

    // First run finishes without an end record in the transcript yet; rerun
    // starts within the slack window before its own log exists.
    finish("first");
    vi.setSystemTime(now + 1_000);
    start(background, "second", { CommandLine: "make" });
    await sweep(now + 2 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([undefined]);

    // A much later log (e.g. from a newer run) must not attach to an older
    // command outside the backgrounding window.
    await backgrounded(9, "make", new Date(now + 90_000), new Date(now));
    await sweep(now + 3 * MINUTE);
    expect(waits().map((item) => item.lastProgressAt)).toEqual([undefined]);
  });

  it.each([4_000, 33_000])(
    "matches a task allocated %i ms before its ACP start",
    async (allocationLead) => {
      start(background, "make", { CommandLine: "make" });
      const logCreated = new Date(now + 500);
      await backgrounded(2, "make", logCreated, new Date(now - allocationLead));
      await sweep(now + MINUTE);
      expect(waits()[0]?.lastProgressAt).toBe(logCreated.toISOString());
    },
  );

  it("matches a log created with buffered startup output", async () => {
    const startedAt = Math.floor(now / 1_000) * 1_000;
    vi.setSystemTime(startedAt);
    const command = "echo starting; sleep 600";
    start(background, "startup", { CommandLine: command });
    const logCreated = new Date(startedAt + 500);
    await backgrounded(2, command, logCreated, new Date(startedAt - 4_000));
    await printed(2, "starting\n", logCreated);
    await sweep(startedAt + MINUTE);
    expect(waits()[0]?.lastProgressAt).toBe(logCreated.toISOString());
  });

  it.each([true, false])(
    "does not match an earlier log that printed recently (birthtime available: %s)",
    async (hasBirthTime) => {
      await backgrounded(2, "make", new Date(now - 1_000));
      await printed(2, "old output\n", new Date(now + 500));
      if (!hasBirthTime) logBirthTimes.get(log(2))!.birthtimeMs = 0;
      start(background, "make", { CommandLine: "make" });
      await sweep(now + MINUTE);
      expect(waits()[0]).not.toHaveProperty("lastProgressAt");
    },
  );

  it("matches using the execution start after a long permission wait", async () => {
    start(background, "make", { CommandLine: "make" });
    background.observe(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "make",
        status: "pending",
      },
      true,
    );
    for (let minute = 1; minute <= 3; minute++)
      await sweep(now + minute * MINUTE);

    const executionStart = now + 4 * MINUTE;
    vi.setSystemTime(executionStart);
    background.observe(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "make",
        status: "in_progress",
      },
      true,
    );
    const logCreated = new Date(executionStart + 500);
    await backgrounded(2, "make", logCreated, new Date(now));
    await sweep(executionStart + MINUTE);
    expect(waits()[0]?.lastProgressAt).toBe(logCreated.toISOString());
  });

  it("matches a command that contains the record's closing words", async () => {
    const command = "cat <<E\nTask logs are available at: here\nE\nsleep 600";
    start(background, "quoting", { CommandLine: command });
    await backgrounded(2, command, new Date(now));
    await sweep(now + MINUTE);
    expect(waits()[0]?.lastProgressAt).toBe(new Date(now).toISOString());
  });

  it("goes back to unknown at once when the log disappears", async () => {
    start(background, "make", { CommandLine: "make" });
    await backgrounded(2, "make", new Date(now));
    await sweep(now + MINUTE);
    expect(waits()[0]?.lastProgressAt).toBeDefined();
    await rm(log(2));
    await sweep(now + 2 * MINUTE);
    expect(waits()[0]).not.toHaveProperty("lastProgressAt");
    await backgrounded(2, "make", new Date(now + 2 * MINUTE));
    await sweep(now + 3 * MINUTE);
    expect(waits()[0]?.lastProgressAt).toBe(
      new Date(now + 2 * MINUTE).toISOString(),
    );
  });

  it("takes undated growth, not truncation, as new output", async () => {
    const at = new Date(now);
    const command = { commandLine: "make", startedAtMs: now };
    await backgrounded(2, "make", at);
    const read = async (nowMs: number) =>
      (await output.read([command], nowMs)).get(command)?.getTime();
    expect(await read(now + MINUTE)).toBe(now);
    await printed(2, "building\n", at);
    expect(await read(now + 2 * MINUTE)).toBe(now + 2 * MINUTE);
    await truncate(log(2), 1);
    await utimes(log(2), at, at);
    expect(await read(now + 3 * MINUTE)).toBe(now + 2 * MINUTE);
  });

  it("publishes a printing command every five minutes, never ten stale", async () => {
    start(background, "chatty", { CommandLine: "make" });
    await backgrounded(2, "make", new Date(now));
    changed.mockClear();
    let oldestMs = 0;
    for (let minute = 1; minute <= 30; minute++) {
      const at = now + minute * MINUTE;
      await printed(2, "x".repeat(minute), new Date(at));
      await sweep(at);
      const published = Date.parse(waits()[0]?.lastProgressAt ?? "");
      oldestMs = Math.max(oldestMs, at - published);
    }
    expect(changed).toHaveBeenCalledTimes(6);
    expect(oldestMs).toBeLessThan(5 * MINUTE);
  });

  it("publishes new output at once when the published time is already old", async () => {
    start(background, "sparse", { CommandLine: "make" });
    await backgrounded(2, "make", new Date(now));
    await sweep(now + MINUTE);
    // Printed just after publication, then again after a long pause.
    await printed(2, "a", new Date(now + MINUTE));
    await sweep(now + 5 * MINUTE);
    const latest = new Date(now + 9 * MINUTE);
    await printed(2, "ab", latest);
    await sweep(now + 9 * MINUTE);
    expect(waits()[0]?.lastProgressAt).toBe(latest.toISOString());
  });

  it("drops a sample whose command ended while it was read", async () => {
    start(background, "reused", { CommandLine: "make" });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(output, "read").mockImplementationOnce(async ([command]) => {
      await held;
      return new Map([[command!, new Date(now)]]);
    });
    const sampled = sweep(now + MINUTE);
    finish("reused");
    start(background, "reused", { CommandLine: "make" });
    changed.mockClear();
    release();
    await sampled;
    expect(waits()[0]).not.toHaveProperty("lastProgressAt");
    expect(changed).not.toHaveBeenCalled();
  });

  it("records a wake timeout only from a usable number", () => {
    for (const [id, NotificationTimeoutSeconds] of Object.entries({
      number: 300,
      text: "300",
      none: null,
      infinite: "Infinity",
      zero: 0,
      word: "soon",
    }))
      start(background, id, { CommandLine: id, NotificationTimeoutSeconds });
    expect(waits().map((item) => item.notificationTimeoutSeconds)).toEqual([
      300,
      300,
      null,
      undefined,
      undefined,
      undefined,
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
