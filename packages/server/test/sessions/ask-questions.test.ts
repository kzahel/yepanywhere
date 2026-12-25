import { appendFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readAntigravityAskQuestions } from "../../src/sessions/antigravity-ask-questions.js";
import { readClaudeAskQuestions } from "../../src/sessions/claude-ask-questions.js";
import { readCodexAsyncQuestions } from "../../src/sessions/codex-async-questions.js";
import type { QuestionSummary } from "../../src/sessions/open-question-scan.js";

const ID = "c0ffee00-0000-4000-8000-000000000210";
const at = "2026-12-20T08:00:00.000Z";
const ask = (mode: "blocking" | "async", title: string) =>
  `Done so far.\n\n[YA-ASK mode=${mode}]\nQ: ${title}\nOptions: Yes | No\n[/YA-ASK]`;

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
  async (_name, provider) => {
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
    expect(await provider.read(root)).toEqual({
      questions: [
        {
          messageId: provider.messageId(1),
          index: 0,
          title: "Rename it?",
          mode: "async",
          age: 0,
          askedAt: at,
        },
        {
          messageId: provider.messageId(2),
          index: 0,
          title: "Drop the column?",
          mode: "blocking",
          age: 0,
          askedAt: at,
        },
      ],
      omitted: false,
    });
    // Any turn answers a blocking question; the other one stays.
    await say("user", "Yes, drop it");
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
