import { appendFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readAntigravityAskQuestions } from "../../src/sessions/antigravity-ask-questions.js";
import { GrokSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/grok-catalog-adapter.js";
import { readClaudeAskQuestions } from "../../src/sessions/claude-ask-questions.js";
import { readCodexAsyncQuestions } from "../../src/sessions/codex-async-questions.js";
import { readGrokAskQuestions } from "../../src/sessions/grok-ask-questions.js";
import { GrokSessionReader } from "../../src/sessions/grok-reader.js";
import { readLoggedAskTitle } from "../../src/sessions/logged-ask-title.js";
import type { QuestionSummary } from "../../src/sessions/open-question-scan.js";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { askFingerprint } from "@yep-anywhere/shared/transcript/yaAskBlocks";

const ID = "c0ffee00-0000-4000-8000-000000000210";
const at = "2026-12-20T08:00:00.000Z";
const ask = (mode: "blocking" | "async", title: string) =>
  `Done so far.\n\n[YA-ASK mode=${mode}]\nQ: ${title}\nOptions: Yes | No\n[/YA-ASK]`;
const doneBlock = (scope: "all" | "step", summary: string) =>
  `Wrapped up.\n\n[YA-DONE scope=${scope}]\nSummary: ${summary}\n[/YA-DONE]`;

interface Transcript {
  /** The transcript's own spelling of what each side said. */
  said(role: "user" | "assistant", text: string, step: number): object[];
  /** Before the first message. */
  head?: object;
  messageId(step: number): string;
  path(root: string): string;
  read(root: string): Promise<QuestionSummary | undefined>;
}

const claudePath = (root: string) => join(root, "session.jsonl");
const codexPath = (root: string) => join(root, "rollout.jsonl");

const providers: Record<string, Transcript> = {
  claude: {
    said: (role, text, step) => [
      {
        type: role,
        uuid: `m${step}`,
        timestamp: at,
        message: {
          role,
          content: role === "user" ? text : [{ type: "text", text }],
        },
      },
    ],
    messageId: (step) => `m${step}`,
    path: claudePath,
    read: (root) => readClaudeAskQuestions(claudePath(root)),
  },
  codex: {
    head: {
      type: "session_meta",
      timestamp: at,
      payload: { id: ID, cwd: "/work", timestamp: at },
    },
    said: (role, text, step) =>
      role === "user"
        ? [
            {
              type: "event_msg",
              timestamp: at,
              payload: { type: "user_message", message: text },
            },
          ]
        : [
            // Saved twice under one id, as Codex does.
            {
              type: "response_item",
              timestamp: at,
              payload: {
                type: "message",
                role,
                id: `m${step}`,
                content: [{ type: "output_text", text }],
              },
            },
            {
              type: "event_msg",
              timestamp: at,
              payload: {
                type: "item_completed",
                item: {
                  type: "AgentMessage",
                  id: `m${step}`,
                  content: [{ type: "Text", text }],
                },
              },
            },
          ],
    messageId: (step) => `m${step}`,
    path: codexPath,
    read: (root) => readCodexAsyncQuestions(codexPath(root)),
  },
  antigravity: {
    said: (role, text, step) => [
      {
        step_index: step,
        source: role === "user" ? "USER_EXPLICIT" : "MODEL",
        type: role === "user" ? "USER_INPUT" : "PLANNER_RESPONSE",
        status: "DONE",
        created_at: at,
        content:
          role === "user" ? `<USER_REQUEST>\n${text}\n</USER_REQUEST>` : text,
      },
    ],
    messageId: (step) => `${ID}:step-${step}:text`,
    path: (root) =>
      join(
        root,
        "brain",
        ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
    read: (root) =>
      readAntigravityAskQuestions(join(root, "conversations"), ID),
  },
  grok: {
    said: (role, text, step) => [
      role === "user"
        ? {
            type: "user",
            prompt_index: step,
            timestamp: at,
            content: [
              { type: "text", text: `<user_query>\n${text}\n</user_query>` },
            ],
          }
        : {
            type: "assistant",
            id: `m${step}`,
            timestamp: at,
            content: text,
            model_id: "grok-4.7-build",
          },
    ],
    messageId: (step) => `m${step}`,
    path: (root) => join(root, "grok", ID, "chat_history.jsonl"),
    read: (root) => readGrokAskQuestions(join(root, "grok", ID)),
  },
};

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-asks-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const lines = (records: readonly object[]) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

it.each(Object.entries(providers))(
  "keeps what %s asks in its text until the user answers",
  async (name, provider) => {
    const path = provider.path(root);
    await mkdir(dirname(path), { recursive: true });
    await mkdir(join(root, "conversations"), { recursive: true });
    let step = 0;
    const say = (role: "user" | "assistant", text: string) =>
      appendFile(path, lines(provider.said(role, text, step++)));
    await writeFile(path, provider.head ? lines([provider.head]) : "");
    const open = async () =>
      (await provider.read(root))?.questions.map(({ title, mode, age }) => [
        title,
        mode,
        age,
      ]);

    await say("user", "Start");
    await say("assistant", ask("async", "Rename it?"));
    await say("assistant", ask("blocking", "Drop the column?"));
    const wake =
      "<ya-boss>\nWorker finished\n\n--------\n\nDetails\n</ya-boss>\n\nNews of the sessions under you.";
    await say(
      "user",
      `(5s ago)\n\n${wake}\n--------\n\n${wake}\n\n[sent 2026-12-25T22:20:34Z]`,
    );
    expect(await provider.read(root)).toEqual({
      questions: [
        {
          messageId: provider.messageId(1),
          index: 0,
          title: "Rename it?",
          ...(name === "antigravity" || name === "grok"
            ? { askFingerprint: expect.any(String) }
            : {}),
          mode: "async",
          age: 0,
          askedAt: at,
        },
        {
          messageId: provider.messageId(2),
          index: 0,
          title: "Drop the column?",
          ...(name === "antigravity" || name === "grok"
            ? { askFingerprint: expect.any(String) }
            : {}),
          mode: "blocking",
          age: 0,
          askedAt: at,
        },
      ],
      omitted: false,
    });
    // Any turn answers a blocking question; the other one stays.
    await say("user", `${wake}\n--------\n\nYes, drop it`);
    expect(await open()).toEqual([["Rename it?", "async", 1]]);
    await say("user", "> Rename it?\n\nNo");
    expect(await open()).toEqual([]);
  },
);

it("does not take Claude's own rows for the user's answer", async () => {
  const path = claudePath(root);
  const user = (content: unknown, extra: object = {}) => ({
    type: "user",
    uuid: "u",
    timestamp: at,
    message: { role: "user", content },
    ...extra,
  });
  await writeFile(
    path,
    lines([
      ...providers.claude!.said("assistant", ask("blocking", "Go on?"), 1),
      user([{ type: "tool_result", tool_use_id: "t", content: "ok" }]),
      user("<task-notification>\n<task-id>b1</task-id>\n</task-notification>"),
      user("<local-command-stdout>Set model</local-command-stdout>"),
      user("[Request interrupted by user]"),
      user("Injected", { isMeta: true }),
      // A subagent's prompt and its question are not the session's.
      user("Look around", { isSidechain: true }),
      {
        ...providers.claude!.said("assistant", ask("blocking", "Mine?"), 2)[0],
        isSidechain: true,
      },
    ]),
  );
  expect((await readClaudeAskQuestions(path))?.questions).toMatchObject([
    { title: "Go on?", age: 0 },
  ]);
  // A message Claude took in mid-turn is the user's.
  await appendFile(
    path,
    lines([
      {
        type: "attachment",
        uuid: "q",
        timestamp: at,
        attachment: {
          type: "queued_command",
          commandMode: "prompt",
          prompt: "Yes",
        },
      },
    ]),
  );
  expect((await readClaudeAskQuestions(path))?.questions).toEqual([]);
});

it.each(Object.entries(providers))(
  "extracts latest [YA-DONE] from %s and ages it on real user turns only",
  async (_name, provider) => {
    const path = provider.path(root);
    await mkdir(dirname(path), { recursive: true });
    await mkdir(join(root, "conversations"), { recursive: true });
    let step = 0;
    const say = (role: "user" | "assistant", text: string) =>
      appendFile(path, lines(provider.said(role, text, step++)));
    await writeFile(path, provider.head ? lines([provider.head]) : "");

    await say("user", "Run the migration.");
    await say("assistant", doneBlock("step", "Schema drafted."));
    expect((await provider.read(root))?.latestDone).toEqual({
      scope: "step",
      summary: "Schema drafted.",
      messageId: provider.messageId(1),
      age: 0,
      doneAt: at,
    });

    await say("assistant", doneBlock("all", "Migration verified."));
    expect((await provider.read(root))?.latestDone).toEqual({
      scope: "all",
      summary: "Migration verified.",
      messageId: provider.messageId(2),
      age: 0,
      doneAt: at,
    });

    // The marker alone, closed by the end of the message.
    await say("assistant", "No defects found.\n\n[YA-DONE scope=all]");
    expect((await provider.read(root))?.latestDone).toMatchObject({
      scope: "all",
      summary: "",
      messageId: provider.messageId(3),
      age: 0,
    });

    // Automatic boss wake does not age latestDone.
    await say(
      "user",
      "<ya-boss>\nNews of the sessions.\n</ya-boss>\n\nNews of the sessions under you.",
    );
    expect((await provider.read(root))?.latestDone?.age).toBe(0);

    // Real user turn ages latestDone to 1.
    await say("user", "Great, now do step 2.");
    expect((await provider.read(root))?.latestDone?.age).toBe(1);
  },
);

it("ignores synthetic Grok user rows and exposes asyncQuestions via GrokSessionReader and catalog adapter", async () => {
  const cwd = "/work/grok-project";
  const sessionsDir = join(root, "grok-sessions");
  const sessionDir = join(sessionsDir, encodeURIComponent(cwd), ID);
  await mkdir(sessionDir, { recursive: true });
  const nowIso = new Date().toISOString();
  await writeFile(
    join(sessionDir, "summary.json"),
    JSON.stringify({
      info: { id: ID, cwd },
      created_at: nowIso,
      updated_at: nowIso,
      generated_title: "Grok worker task",
      current_model_id: "grok-4.7-build",
    }),
  );
  await writeFile(
    join(sessionDir, "chat_history.jsonl"),
    lines([
      {
        type: "user",
        content: [
          {
            type: "text",
            text: "<user_info>\nOS Version: linux\n</user_info>",
          },
        ],
      },
      {
        type: "user",
        synthetic_reason: "system_reminder",
        content: [
          {
            type: "text",
            text: "<system-reminder>\nSkills...\n</system-reminder>",
          },
        ],
      },
      {
        type: "user",
        prompt_index: 0,
        content: [
          {
            type: "text",
            text: "<user_query>\nShip the change.\n</user_query>",
          },
        ],
      },
      {
        type: "assistant",
        content: `${ask("blocking", "Proceed with deploy?")}\n\n${doneBlock("all", "All three renders passed.")}`,
        model_id: "grok-4.7-build",
      },
      {
        type: "user",
        prompt_index: 1,
        synthetic_reason: "task_completed",
        content: [
          {
            type: "text",
            text: "<system-reminder>\nBackground task completed\n</system-reminder>",
          },
        ],
      },
    ]),
  );

  const summary = await readGrokAskQuestions(sessionDir);
  expect(summary?.questions).toMatchObject([
    { title: "Proceed with deploy?", mode: "blocking", age: 0 },
  ]);
  expect(summary?.latestDone).toMatchObject({
    scope: "all",
    summary: "All three renders passed.",
    age: 0,
  });
  expect(summary?.latestDone?.messageId).toMatch(/^grok-chat-p0-[0-9a-f]{16}$/);

  const projectId = toUrlProjectId(cwd);
  const reader = new GrokSessionReader({ sessionsDir });
  try {
    const sessionSummary = await reader.getSessionSummary(ID, projectId);
    expect(sessionSummary?.asyncQuestions?.latestDone).toMatchObject({
      scope: "all",
      summary: "All three renders passed.",
      age: 0,
    });
  } finally {
    await reader.close();
  }

  const adapter = new GrokSessionCatalogAdapter({ sessionsDir });
  const scan1 = await adapter.scan({
    catalogEpoch: "test-epoch",
    mode: { kind: "complete" },
    targetGeneration: 1,
    signal: new AbortController().signal,
  });
  const rows1 = [];
  for await (const row of scan1.rows) rows1.push(row);
  expect(rows1).toHaveLength(1);
  expect(rows1[0]?.asyncQuestions?.latestDone).toMatchObject({
    scope: "all",
    summary: "All three renders passed.",
    age: 0,
  });
  scan1.accepted?.({ catalogEpoch: "test-epoch", catalogGeneration: 1 });

  // Appending an identical completion on a later turn produces a distinct
  // messageId (via prompt_index) and advances the catalog sourceVersion even
  // when summary.json is untouched.
  await appendFile(
    join(sessionDir, "chat_history.jsonl"),
    lines([
      {
        type: "user",
        prompt_index: 2,
        content: [
          { type: "text", text: "<user_query>\nRun again.\n</user_query>" },
        ],
      },
      {
        type: "assistant",
        content: `${ask("blocking", "Proceed with deploy?")}\n\n${doneBlock("all", "All three renders passed.")}`,
        model_id: "grok-4.7-build",
      },
    ]),
  );
  const summary2 = await readGrokAskQuestions(sessionDir);
  expect(summary2?.latestDone?.messageId).toMatch(
    /^grok-chat-p2-[0-9a-f]{16}$/,
  );
  expect(summary2?.latestDone?.messageId).not.toBe(
    summary?.latestDone?.messageId,
  );
  const scan2 = await adapter
    .forChangedPaths(new Set([join(sessionDir, "chat_history.jsonl")]))
    .scan({
      catalogEpoch: "test-epoch",
      mode: { kind: "complete" },
      targetGeneration: 2,
      signal: new AbortController().signal,
    });
  expect(scan2.partial).toBe(true);
  const rows2 = [];
  for await (const row of scan2.rows) rows2.push(row);
  expect(rows2).toHaveLength(1);
  expect(rows2[0]?.asyncQuestions?.latestDone?.messageId).toBe(
    summary2?.latestDone?.messageId,
  );
  expect(rows2[0]?.sourceVersion).not.toBe(rows1[0]?.sourceVersion);
});

it.each(["claude", "antigravity", "grok"])(
  "lists a question %s passes on without words until its own session is answered",
  async (name) => {
    const provider = providers[name]!;
    const path = provider.path(root);
    await mkdir(dirname(path), { recursive: true });
    await mkdir(join(root, "conversations"), { recursive: true });
    let step = 0;
    const say = (role: "user" | "assistant", text: string) =>
      appendFile(path, lines(provider.said(role, text, step++)));
    await writeFile(path, provider.head ? lines([provider.head]) : "");
    await say("user", "Start");
    await say(
      "assistant",
      "[YA-ASK mode=async session=worker-1-long request=r1]\n[/YA-ASK]",
    );
    const answered = (session: string) =>
      `<ya-boss>\nNews:\n  User answered ${session} (request=r1): "Yes"\n</ya-boss>\n\nGo on`;
    await say("user", answered("worker-2"));
    const title = "Question from session worker-1";
    const [question] = (await provider.read(root))!.questions;
    expect(question).toMatchObject({ title });
    // The page finds the card by the title it shows.
    if (name !== "claude")
      expect(question!.askFingerprint).toBe(
        askFingerprint({ title, mode: "async", options: [] }),
      );
    await say("user", answered("worker-1"));
    expect((await provider.read(root))!.questions).toEqual([]);
  },
);

it("reads what a message asked by its id in the log, answered or not", async () => {
  const sessionsDir = join(root, "grok-sessions");
  const grokDir = join(sessionsDir, encodeURIComponent("/work/app"), ID);
  const stores = {
    antigravity: [join(root, "elsewhere"), join(root, "conversations")],
    grok: sessionsDir,
  };
  await mkdir(join(root, "conversations"), { recursive: true });
  await mkdir(grokDir, { recursive: true });
  await writeFile(
    join(grokDir, "summary.json"),
    JSON.stringify({ info: { id: ID, cwd: "/work/app" } }),
  );
  const logs = [
    {
      path: providers.antigravity!.path(root),
      said: providers.antigravity!.said,
      read: providers.antigravity!.read,
    },
    {
      path: join(grokDir, "chat_history.jsonl"),
      // Without ids of Grok's own, as its live rows have others.
      said: (...said: Parameters<Transcript["said"]>) =>
        providers
          .grok!.said(...said)
          .map((record) => ({ ...record, id: undefined })),
      read: () => readGrokAskQuestions(grokDir),
    },
  ];
  for (const { path, said, read } of logs) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      lines([
        ...said("user", "Start", 0),
        ...said("assistant", ask("async", "Rename it?"), 1),
        ...said("assistant", ask("async", "Drop it?"), 2),
      ]),
    );
    const { messageId } = (await read(root))!.questions[0]!;
    await appendFile(path, lines(said("user", "> Rename it?\n\nNo", 3)));
    expect((await read(root))!.questions).toMatchObject([
      { title: "Drop it?" },
    ]);
    expect(await readLoggedAskTitle(ID, messageId, stores)).toBe("Rename it?");
  }
  for (const id of [`${ID}:step-9:text`, "grok-chat-p0-0", "../x:step-1:text"])
    expect(await readLoggedAskTitle(ID, id, stores)).toBeUndefined();
});
