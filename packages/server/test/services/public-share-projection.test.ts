import {
  type AppMessage,
  type AppSession,
  isPublicSessionShareResponse,
  PROJECT_BOSS_NEWS_TEXT,
  splitProjectBossNote,
  toUrlProjectId,
  wrapProjectBossNote,
} from "@yep-anywhere/shared";
import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import type { Message } from "@yep-anywhere/shared/transcript/message";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  projectPublicShareSession,
  publicSharePromptText,
  VISIBLE_SYSTEM_SUBTYPES,
} from "../../src/services/public-share-projection.js";

const projectId = toUrlProjectId("/work/project");
const ROSTER = "- private-worker in /work/other: docs/private-plan.md";

function makeSession(
  messages: unknown[],
  overrides: Partial<AppSession> = {},
): AppSession {
  return {
    id: "session-1",
    projectId,
    title: "Title",
    fullTitle: "Title",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:01:00.000Z",
    messageCount: messages.length,
    ownership: { owner: "none" },
    provider: "claude",
    messages: messages as AppMessage[],
    ...overrides,
  };
}

function user(content: unknown, fields: Record<string, unknown> = {}) {
  return {
    type: "user",
    uuid: "user-1",
    message: { role: "user", content },
    ...fields,
  };
}

function assistant(content: unknown, fields: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    uuid: "assistant-1",
    message: { role: "assistant", content },
    ...fields,
  };
}

/** Rows as the viewer draws them, without the raw messages behind them. */
function visibleRows(session: AppSession): RenderItem[] {
  return compileTranscriptProjection(session.messages as Message[]).map(
    (item) => ({ ...item, sourceMessages: [] }),
  );
}

describe("projectPublicShareSession", () => {
  it.each([...VISIBLE_SYSTEM_SUBTYPES])(
    "accepts projected %s rows in the viewer",
    (subtype) => {
      const examples: Record<string, object> = {
        codex_tool_orphans: { orphanedToolUseIds: ["call"] },
        rewound_group: {
          content: "",
          rewoundGroupId: "group",
          rewoundGroup: {
            reason: "clear",
            cutTurnIndex: 1,
            droppedTurnCount: 1,
            rowCount: 2,
            at: "2026-12-25T00:00:00Z",
          },
        },
        session_writes_lost: {
          error_code: "ENOSPC",
          lost: ["transcript"],
          transcript_session_ids: ["private"],
        },
      };
      const session = projectPublicShareSession(
        makeSession([
          {
            type: "system",
            uuid: "s1",
            subtype,
            ...(examples[subtype] ?? { content: "Notice" }),
          },
        ]),
      );
      expect(session.messages).toMatchObject([{ type: "system", subtype }]);
      expect(session.messages[0]).not.toHaveProperty("transcript_session_ids");
      expect(
        isPublicSessionShareResponse({
          share: {
            mode: "live",
            title: null,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            source: { projectId, sessionId: session.id },
          },
          session,
        }),
      ).toBe(true);
    },
  );

  it("serializes no session, row or block field the viewer does not read", () => {
    const secret = "PRIVATE";
    const session = makeSession(
      [
        user("hello", {
          cwd: secret,
          gitBranch: secret,
          deliveredBySession: { sessionId: secret, title: secret },
          messageMetadata: { sourceSessionId: secret },
          origin: { kind: "human", detail: secret },
          someLaterField: secret,
        }),
        assistant(
          [
            { type: "thinking", thinking: "Hm", signature: secret.repeat(9) },
            { type: "server_tool_use", input: secret },
            { type: "text", text: "Done", someLaterField: secret },
            { type: "tool_use", id: "t1", name: "Edit", input: {} },
          ],
          { requestId: secret, codexFileLinkBase: secret },
        ),
        user([{ type: "tool_result", tool_use_id: "t1", content: "ok" }], {
          toolUseResult: { filePath: "a.ts", originalFile: secret },
        }),
        { type: "system", subtype: "init", session_id: "s", cwd: secret },
        { type: "queue-operation", operation: "enqueue", content: secret },
        user(secret, { isMeta: true, turnCompanion: true }),
      ],
      {
        initialPrompt: secret,
        lastAgentText: secret,
        createdBySessionId: secret,
        executor: secret,
        providerChildren: [
          {
            id: "child",
            parentSessionId: "session-1",
            title: secret,
            updatedAt: "2026-12-25T00:00:00.000Z",
          },
        ],
      },
    );

    const projected = projectPublicShareSession(session);

    expect(JSON.stringify(projected)).not.toContain(secret);
    expect(projected.messages).toHaveLength(3);
    expect(
      isPublicSessionShareResponse({
        share: {
          mode: "live",
          title: null,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          source: { projectId, sessionId: session.id },
        },
        session: projected,
      }),
    ).toBe(true);
  });

  it("removes every boss note, and the links only a note contained", () => {
    const joined = [
      wrapProjectBossNote(ROSTER, "First request"),
      `[sent 2026-12-25T00:00:00Z]\n\n${wrapProjectBossNote(ROSTER, "See docs/plan.md")}`,
    ].join("\n--------\n\n");
    const projected = projectPublicShareSession(
      makeSession([
        user(joined, {
          content: joined,
          _projectPathLinks: [
            { text: "docs/private-plan.md", filePath: "docs/private-plan.md" },
            { text: "docs/plan.md", filePath: "docs/plan.md" },
          ],
        }),
        user([
          { type: "text", text: wrapProjectBossNote(ROSTER, "In a block") },
        ]),
        user(wrapProjectBossNote(ROSTER, PROJECT_BOSS_NEWS_TEXT)),
      ]),
    );

    const wire = JSON.stringify(projected);
    expect(wire).not.toContain("private");
    expect(wire).not.toContain(PROJECT_BOSS_NEWS_TEXT);
    expect(wire).toContain("First request");
    expect(wire).toContain("In a block");
    expect(projected.messages[0]?._projectPathLinks).toEqual([
      { text: "docs/plan.md", filePath: "docs/plan.md" },
    ]);
  });

  it("draws the same rows as the source transcript", () => {
    const workspace = JSON.parse(
      readFileSync(
        new URL(
          "../../../client/src/demo/fixtures/workspace.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as {
      sessionDetails: Record<string, { detail: { messages: AppMessage[] } }>;
    };
    const transcripts = Object.values(workspace.sessionDetails).map(
      (stored) => stored.detail.messages,
    );
    transcripts.push([
      user("<task-notification><status>done</status></task-notification>", {
        origin: { kind: "task-notification" },
      }),
      {
        type: "system",
        subtype: "model_refusal_fallback",
        uuid: "s1",
        content: "Retried",
        originalModel: "a",
        fallbackModel: "b",
      },
      {
        type: "system",
        subtype: "config_ack",
        uuid: "s2",
        content: "Set",
        configModel: "m",
        configMismatch: true,
      },
      { type: "system", subtype: "away_summary", uuid: "s3", content: "Recap" },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "s4",
        content: "Compacted",
        compactMetadata: { trigger: "auto" },
        compactSummaryText: "Summary",
      },
      assistant(
        [
          {
            type: "thinking",
            thinking: "Progress",
            signature: Buffer.from(
              `${"\0".repeat(8)}\x42\x09narration${"x".repeat(40)}`,
              "latin1",
            ).toString("base64"),
          },
          { type: "tool_use", id: "lost", name: "Bash", input: {} },
        ],
        { uuid: "a2" },
      ),
      {
        type: "system",
        subtype: "codex_tool_orphans",
        uuid: "s5",
        orphanedToolUseIds: ["lost"],
      },
    ] as unknown as AppMessage[]);

    let rows = 0;
    for (const messages of transcripts) {
      const session = makeSession(messages);
      const expected = visibleRows(session).map((row) => {
        // The viewer's one intended difference: YA's own news stays private.
        if (
          row.type === "user_prompt" &&
          typeof row.content === "string" &&
          splitProjectBossNote(row.content).text === PROJECT_BOSS_NEWS_TEXT
        )
          return { ...row, content: "" };
        if (row.type !== "tool_call" || !row.toolResult?.structured) return row;
        const { originalFile: _unread, ...structured } = row.toolResult
          .structured as Record<string, unknown>;
        return { ...row, toolResult: { ...row.toolResult, structured } };
      });
      rows += expected.length;
      expect(visibleRows(projectPublicShareSession(session))).toEqual(expected);
    }
    expect(rows).toBeGreaterThan(50);
  });
});

describe("publicSharePromptText", () => {
  const note = wrapProjectBossNote(ROSTER, "Plan the release");
  const collapsed = note.replace(/\s+/g, " ");

  it.each([
    ["as sent", note, "Plan the release"],
    ["with collapsed whitespace", collapsed, "Plan the release"],
    ["cut off inside the note", collapsed.slice(0, 40), ""],
    [
      "behind a time marker",
      `(5s ago) ${collapsed}`,
      "(5s ago) Plan the release",
    ],
    ["ordinary text", "Explain <ya-boss> tags", "Explain <ya-boss> tags"],
  ])("handles a preview %s", (_label, stored, expected) => {
    expect(publicSharePromptText(stored)).toBe(expected);
  });
});
