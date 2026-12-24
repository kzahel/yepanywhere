import { describe, expect, it } from "vitest";
import {
  type PaginationInfo,
  sliceAfterMessageId,
  sliceAfterMessageIdWithMatch,
  sliceAtCompactAndUserTurnBoundaries,
  sliceAtCompactBoundaries,
  sliceAtUserTurnBoundary,
} from "../../src/sessions/pagination.js";
import type { Message } from "../../src/supervisor/types.js";

/** Helper to create a minimal message */
function msg(type: string, uuid: string, subtype?: string): Message {
  return { type, uuid, ...(subtype && { subtype }) } as Message;
}

/** Helper to create a compact_boundary message */
function compactBoundary(uuid: string): Message {
  return msg("system", uuid, "compact_boundary");
}

/** The synthetic header row the reader places before a rewound group. */
function rewoundHeader(groupId: string, parentGroupId?: string): Message {
  return rewoundRow(
    msg("system", `rewound-group-${groupId}`, "rewound_group"),
    groupId,
    parentGroupId,
  );
}

function rewoundRow(
  message: Message,
  groupId: string,
  parentGroupId?: string,
): Message {
  return {
    ...message,
    rewoundGroupId: groupId,
    ...(parentGroupId ? { rewoundParentGroupId: parentGroupId } : {}),
  } as Message;
}

describe("sliceAtCompactBoundaries", () => {
  it("slices incremental messages after a known message id", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("user", "u2"),
      msg("assistant", "a2"),
    ];

    expect(sliceAfterMessageId(messages, "a1")).toEqual([
      msg("user", "u2"),
      msg("assistant", "a2"),
    ]);
  });

  it("keeps messages unchanged when the incremental anchor is missing", () => {
    const messages = [msg("user", "u1"), msg("assistant", "a1")];

    expect(sliceAfterMessageId(messages, "missing")).toBe(messages);
  });

  it("reports whether the incremental anchor was found", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("user", "u2"),
    ];

    expect(sliceAfterMessageIdWithMatch(messages, "a1")).toEqual({
      messages: [msg("user", "u2")],
      found: true,
    });
    expect(sliceAfterMessageIdWithMatch(messages, "missing")).toEqual({
      messages,
      found: false,
    });
  });

  it("keeps messages unchanged when no incremental anchor is requested", () => {
    const messages = [msg("user", "u1"), msg("assistant", "a1")];

    expect(sliceAfterMessageId(messages)).toBe(messages);
  });

  it("finds a cursor by an input a row stands for, after any row's own id", () => {
    const row = (uuid: string, inputMessageIds?: string[]): Message => ({
      uuid,
      type: "user",
      message: { role: "user", content: uuid },
      ...(inputMessageIds ? { inputMessageIds } : {}),
    });
    const rows = [row("a"), row("b", ["steer", "c", "b"]), row("c"), row("d")];
    expect(sliceAfterMessageId(rows, "steer")).toEqual(rows.slice(2));
    expect(sliceAtCompactBoundaries(rows, 1, "steer").messages).toEqual(
      rows.slice(0, 1),
    );
    expect(sliceAtUserTurnBoundary(rows, 1, "steer").messages).toEqual(
      rows.slice(1),
    );
    expect(sliceAfterMessageId(rows, "c")).toEqual(rows.slice(3));
  });

  it("returns all messages when no compactions exist", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("user", "u2"),
      msg("assistant", "a2"),
    ];

    const result = sliceAtCompactBoundaries(messages, 2);

    expect(result.messages).toEqual(messages);
    expect(result.pagination).toEqual({
      hasOlderMessages: false,
      totalMessageCount: 4,
      returnedMessageCount: 4,
      truncatedBeforeMessageId: undefined,
      totalCompactions: 0,
    } satisfies PaginationInfo);
  });

  it("returns all messages when fewer compactions than requested", () => {
    const messages = [
      msg("user", "u1"),
      compactBoundary("cb1"),
      msg("assistant", "a1"),
    ];

    const result = sliceAtCompactBoundaries(messages, 2);

    expect(result.messages).toEqual(messages);
    expect(result.pagination.hasOlderMessages).toBe(false);
    expect(result.pagination.totalCompactions).toBe(1);
    expect(result.pagination.returnedMessageCount).toBe(3);
  });

  it("starts at first boundary when compactions equal requested count", () => {
    const messages = [
      msg("user", "u0"),
      compactBoundary("cb1"),
      msg("user", "u1"),
      compactBoundary("cb2"),
      msg("assistant", "a1"),
    ];

    const result = sliceAtCompactBoundaries(messages, 2);

    expect(result.messages).toEqual([
      compactBoundary("cb1"),
      msg("user", "u1"),
      compactBoundary("cb2"),
      msg("assistant", "a1"),
    ]);
    expect(result.pagination).toEqual({
      hasOlderMessages: true,
      totalMessageCount: 5,
      returnedMessageCount: 4,
      truncatedBeforeMessageId: "cb1",
      totalCompactions: 2,
    } satisfies PaginationInfo);
  });

  it("returns all messages when exactly one compaction exists for tail two", () => {
    const messages = [
      msg("user", "u0"),
      compactBoundary("cb1"),
      msg("assistant", "a1"),
    ];

    const result = sliceAtCompactBoundaries(messages, 2);

    expect(result.messages).toEqual(messages);
    expect(result.pagination.hasOlderMessages).toBe(false);
    expect(result.pagination.returnedMessageCount).toBe(3);
    expect(result.pagination.totalCompactions).toBe(1);
  });

  it("truncates to last N compactions", () => {
    const messages = [
      msg("user", "u1"), // 0 - truncated
      compactBoundary("cb1"), // 1 - truncated
      msg("assistant", "a1"), // 2 - truncated
      msg("user", "u2"), // 3 - truncated
      compactBoundary("cb2"), // 4 - truncated
      msg("assistant", "a2"), // 5 - truncated
      compactBoundary("cb3"), // 6 - truncated
      msg("user", "u3"), // 7 - truncated
      compactBoundary("cb4"), // 8 - included (boundary starts here)
      msg("assistant", "a3"), // 9 - included
      compactBoundary("cb5"), // 10 - included
      msg("user", "u4"), // 11 - included
      msg("assistant", "a4"), // 12 - included
    ];

    const result = sliceAtCompactBoundaries(messages, 2);

    expect(result.messages.length).toBe(5);
    expect(result.messages[0]).toEqual(compactBoundary("cb4"));
    expect(result.messages[4]).toEqual(msg("assistant", "a4"));
    expect(result.pagination).toEqual({
      hasOlderMessages: true,
      totalMessageCount: 13,
      returnedMessageCount: 5,
      truncatedBeforeMessageId: "cb4",
      totalCompactions: 5,
    } satisfies PaginationInfo);
  });

  it("handles tailCompactions=1", () => {
    const messages = [
      msg("user", "u1"),
      compactBoundary("cb1"),
      msg("assistant", "a1"),
      compactBoundary("cb2"),
      msg("user", "u2"),
    ];

    const result = sliceAtCompactBoundaries(messages, 1);

    expect(result.messages.length).toBe(2);
    expect(result.messages[0]).toEqual(compactBoundary("cb2"));
    expect(result.messages[1]).toEqual(msg("user", "u2"));
    expect(result.pagination.hasOlderMessages).toBe(true);
    expect(result.pagination.truncatedBeforeMessageId).toBe("cb2");
  });

  it("supports beforeMessageId cursor for loading older chunks", () => {
    const messages = [
      msg("user", "u1"), // 0
      compactBoundary("cb1"), // 1
      msg("assistant", "a1"), // 2
      compactBoundary("cb2"), // 3
      msg("user", "u2"), // 4
      compactBoundary("cb3"), // 5 - beforeMessageId points here
      msg("assistant", "a2"), // 6
    ];

    // Load the chunk before cb3 with tailCompactions=1
    const result = sliceAtCompactBoundaries(messages, 1, "cb3");

    // Working set is messages[0..4], last boundary is cb2
    expect(result.messages.length).toBe(2);
    expect(result.messages[0]).toEqual(compactBoundary("cb2"));
    expect(result.messages[1]).toEqual(msg("user", "u2"));
    expect(result.pagination.hasOlderMessages).toBe(true);
    expect(result.pagination.truncatedBeforeMessageId).toBe("cb2");
  });

  it("returns all remaining when cursor chunk has no compactions", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      compactBoundary("cb1"),
      msg("user", "u2"),
    ];

    // Load chunk before cb1
    const result = sliceAtCompactBoundaries(messages, 2, "cb1");

    // Working set is [u1, a1], no compactions → return all
    expect(result.messages.length).toBe(2);
    expect(result.messages[0]).toEqual(msg("user", "u1"));
    expect(result.pagination.hasOlderMessages).toBe(false);
  });

  it("handles single message session", () => {
    const messages = [msg("user", "u1")];
    const result = sliceAtCompactBoundaries(messages, 2);

    expect(result.messages).toEqual(messages);
    expect(result.pagination.hasOlderMessages).toBe(false);
    expect(result.pagination.totalMessageCount).toBe(1);
  });

  it("handles empty message array", () => {
    const result = sliceAtCompactBoundaries([], 2);

    expect(result.messages).toEqual([]);
    expect(result.pagination.hasOlderMessages).toBe(false);
    expect(result.pagination.totalMessageCount).toBe(0);
  });

  it("works with Codex-style linear sessions (no DAG)", () => {
    // Codex sessions have the same compact_boundary subtype after normalization
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      {
        type: "system",
        uuid: "cb1",
        subtype: "compact_boundary",
        content: "Context compacted",
      } as Message,
      msg("user", "u2"),
      msg("assistant", "a2"),
      {
        type: "system",
        uuid: "cb2",
        subtype: "compact_boundary",
        content: "Context compacted",
      } as Message,
      msg("user", "u3"),
      msg("assistant", "a3"),
      {
        type: "system",
        uuid: "cb3",
        subtype: "compact_boundary",
        content: "Context compacted",
      } as Message,
      msg("user", "u4"),
    ];

    const result = sliceAtCompactBoundaries(messages, 2);

    // cb2, u3, a3, cb3, u4 = 5 messages from 2nd-to-last boundary onward
    expect(result.messages.length).toBe(5);
    expect(result.messages[0]?.uuid).toBe("cb2");
    expect(result.messages[4]?.uuid).toBe("u4");
    expect(result.pagination.hasOlderMessages).toBe(true);
    expect(result.pagination.totalCompactions).toBe(3);
  });

  it("gracefully handles beforeMessageId not found", () => {
    const messages = [
      msg("user", "u1"),
      compactBoundary("cb1"),
      msg("assistant", "a1"),
    ];

    // Non-existent ID means there is no safe older page to prepend.
    const result = sliceAtCompactBoundaries(messages, 2, "nonexistent");

    expect(result.messages).toEqual([]);
    expect(result.pagination.hasOlderMessages).toBe(false);
  });

  it("progressive loading: loads all messages across multiple fetches", () => {
    const messages = [
      msg("user", "u0"), // pre-compaction content
      compactBoundary("cb1"),
      msg("assistant", "a1"),
      compactBoundary("cb2"),
      msg("user", "u2"),
      compactBoundary("cb3"),
      msg("assistant", "a3"),
      compactBoundary("cb4"),
      msg("user", "u4"),
      msg("assistant", "a4"),
    ];

    // First load: tail 2 compactions
    // cb3, a3, cb4, u4, a4 = 5 messages from cb3 onward
    const first = sliceAtCompactBoundaries(messages, 2);
    expect(first.pagination.hasOlderMessages).toBe(true);
    expect(first.messages[0]?.uuid).toBe("cb3");
    expect(first.messages.length).toBe(5);

    // Second load: 2 compactions before cb3. Working set is
    // u0, cb1, a1, cb2, u2, so the page starts at cb1 and leaves u0 for a
    // final older-page request.
    const second = sliceAtCompactBoundaries(
      messages,
      2,
      first.pagination.truncatedBeforeMessageId,
    );
    expect(second.pagination.hasOlderMessages).toBe(true);
    expect(second.messages[0]?.uuid).toBe("cb1");
    expect(second.messages.length).toBe(4);

    // Third load: prefix before cb1 has no compactions, so it returns the
    // opening pre-compaction content.
    const third = sliceAtCompactBoundaries(
      messages,
      2,
      second.pagination.truncatedBeforeMessageId,
    );
    expect(third.pagination.hasOlderMessages).toBe(false);
    expect(third.messages[0]?.uuid).toBe("u0");
    expect(third.messages.length).toBe(1);

    // Together they cover all messages
    const allLoaded = [
      ...third.messages,
      ...second.messages,
      ...first.messages,
    ];
    expect(allLoaded.length).toBe(messages.length);
  });

  it("ignores system messages with other subtypes", () => {
    const messages = [
      msg("user", "u1"),
      msg("system", "s1", "init"),
      msg("system", "s2", "status"),
      compactBoundary("cb1"),
      msg("assistant", "a1"),
      compactBoundary("cb2"),
      msg("user", "u2"),
    ];

    const result = sliceAtCompactBoundaries(messages, 1);

    // Only cb2 counted as last compaction
    expect(result.messages.length).toBe(2);
    expect(result.messages[0]?.uuid).toBe("cb2");
    expect(result.pagination.totalCompactions).toBe(2);
    expect(result.pagination.hasOlderMessages).toBe(true);
  });

  it("starts at the outermost header when the boundary was rewound", () => {
    // A compaction inside rw-b's dropped span, which rw-a later enclosed.
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      rewoundHeader("rw-a"),
      rewoundRow(msg("user", "u2"), "rw-a"),
      rewoundHeader("rw-b", "rw-a"),
      rewoundRow(msg("assistant", "a2"), "rw-b", "rw-a"),
      rewoundRow(compactBoundary("cb1"), "rw-b", "rw-a"),
      rewoundRow(msg("user", "u3"), "rw-b", "rw-a"),
      msg("user", "u4"),
      msg("assistant", "a4"),
    ];

    const result = sliceAtCompactBoundaries(messages, 1);

    expect(result.messages[0]?.uuid).toBe("rewound-group-rw-a");
    expect(result.messages).toHaveLength(8);
    expect(result.pagination.truncatedBeforeMessageId).toBe(
      "rewound-group-rw-a",
    );
  });
});

describe("sliceAtUserTurnBoundary", () => {
  it("measures the window in live turns, not turns a rewind dropped", () => {
    const rewound = (m: Message): Message =>
      ({ ...m, rewoundGroupId: "rw-1" }) as Message;
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("user", "u2"),
      msg("assistant", "a2"),
      msg("system", "rewound-group-rw-1", "rewound_group"),
      rewound(msg("user", "u3")),
      rewound(msg("assistant", "a3")),
      rewound(msg("user", "u4")),
      rewound(msg("assistant", "a4")),
    ];

    const result = sliceAtUserTurnBoundary(messages, 1);

    // One live turn back is u2; the two dropped turns after it come along as
    // its grouped history rather than consuming the window.
    expect(result.messages.map((m) => m.uuid)).toEqual([
      "u2",
      "a2",
      "rewound-group-rw-1",
      "u3",
      "a3",
      "u4",
      "a4",
    ]);
    expect(result.pagination.totalUserTurns).toBe(2);
  });

  it("starts a window inside a nested group at its outermost header", () => {
    // Clears made innermost first: rw-c dropped u4, rw-b's cut u3 was later
    // dropped by rw-a. Only rw-a's header shows while rw-a is collapsed.
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      rewoundHeader("rw-a"),
      rewoundRow(msg("user", "u2"), "rw-a"),
      rewoundRow(msg("user", "u3"), "rw-a"),
      rewoundHeader("rw-b", "rw-a"),
      rewoundRow(msg("assistant", "a3"), "rw-b", "rw-a"),
      rewoundHeader("rw-c", "rw-b"),
      rewoundRow(msg("user", "u4"), "rw-c", "rw-b"),
      rewoundRow(msg("assistant", "a4"), "rw-c", "rw-b"),
      msg("user", "u5"),
      msg("assistant", "a5"),
    ];

    const result = sliceAtUserTurnBoundary(messages, 20, "u4");

    expect(result.messages[0]?.uuid).toBe("rewound-group-rw-a");
    expect(result.messages).toHaveLength(10);
    expect(result.pagination.truncatedBeforeMessageId).toBe(
      "rewound-group-rw-a",
    );
  });

  it("returns only the requested recent user-turn tail", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("user", "u2"),
      msg("assistant", "a2"),
      msg("user", "u3"),
      msg("assistant", "a3"),
    ];

    const result = sliceAtUserTurnBoundary(messages, 2);

    expect(result.messages).toEqual([
      msg("user", "u2"),
      msg("assistant", "a2"),
      msg("user", "u3"),
      msg("assistant", "a3"),
    ]);
    expect(result.pagination).toEqual({
      hasOlderMessages: true,
      totalMessageCount: 6,
      returnedMessageCount: 4,
      truncatedBeforeMessageId: "u2",
      totalCompactions: 0,
      totalUserTurns: 3,
      truncatedBy: "user_turn",
    } satisfies PaginationInfo);
  });

  it("does not count compact summaries, command wrappers, or skill bodies as turns", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      compactBoundary("cb1"),
      {
        type: "user",
        uuid: "summary",
        isCompactSummary: true,
        message: { role: "user", content: "Summary of previous context" },
      },
      {
        type: "user",
        uuid: "provider-context",
        isSynthetic: true,
        message: { role: "user", content: "Provider-injected context" },
      },
      {
        type: "user",
        uuid: "caveat",
        isMeta: true,
        message: {
          role: "user",
          content: "<local-command-caveat>Caveat</local-command-caveat>",
        },
      },
      {
        type: "user",
        uuid: "command",
        message: {
          role: "user",
          content:
            "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>",
        },
      },
      {
        type: "user",
        uuid: "stdout",
        message: {
          role: "user",
          content: "<local-command-stdout>Compacted </local-command-stdout>",
        },
      },
      {
        type: "user",
        uuid: "skill-command",
        message: {
          role: "user",
          content:
            "<command-message>harsh-review</command-message>\n" +
            "<command-name>/harsh-review</command-name>\n" +
            "<command-args>last 10 commits</command-args>",
        },
      },
      {
        type: "user",
        uuid: "skill-body",
        parentUuid: "skill-command",
        isMeta: true,
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text:
                "Base directory for this skill: /home/graehl/.claude/skills/harsh-review\n\n" +
                "# Harsh review\n\nFirst classify each changed artifact.",
            },
          ],
        },
      },
      msg("user", "u2"),
      msg("assistant", "a2"),
      {
        type: "user",
        uuid: "turn-companion",
        isMeta: true,
        turnCompanion: true,
        message: {
          role: "user",
          content: "<system-reminder>\nBash\n</system-reminder>",
        },
      },
      msg("user", "u3"),
      msg("assistant", "a3"),
    ] as Message[];

    const result = sliceAtUserTurnBoundary(messages, 2);

    expect(result.messages[0]).toEqual(msg("user", "u2"));
    expect(result.pagination.totalUserTurns).toBe(3);
    expect(result.pagination.totalCompactions).toBe(1);
    expect(result.pagination.truncatedBeforeMessageId).toBe("u2");
  });

  it("does not count tool-result-only rows as user turns", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      {
        type: "user",
        uuid: "tool-result",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool-1" }],
        },
      },
      msg("assistant", "a2"),
      msg("user", "u2"),
      msg("assistant", "a3"),
    ] as Message[];

    const result = sliceAtUserTurnBoundary(messages, 1);

    expect(result.messages[0]).toEqual(msg("user", "u2"));
    expect(result.pagination.totalUserTurns).toBe(2);
  });

  it("can start at a clicked user turn id", () => {
    const messages = [
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("user", "u2"),
      msg("assistant", "a2"),
      msg("user", "u3"),
    ];

    const result = sliceAtUserTurnBoundary(messages, 20, "u2");

    expect(result.messages).toEqual([
      msg("user", "u2"),
      msg("assistant", "a2"),
      msg("user", "u3"),
    ]);
    expect(result.pagination.hasOlderMessages).toBe(true);
    expect(result.pagination.truncatedBeforeMessageId).toBe("u2");
  });

  it("does not invent a tail when the clicked id is missing", () => {
    const messages = [msg("user", "u1"), msg("assistant", "a1")];

    const result = sliceAtUserTurnBoundary(messages, 20, "missing");

    expect(result.messages).toEqual([]);
    expect(result.pagination.hasOlderMessages).toBe(false);
    expect(result.pagination.returnedMessageCount).toBe(0);
  });
});

describe("sliceAtCompactAndUserTurnBoundaries", () => {
  it("keeps the compact scope when twenty turns would return older history", () => {
    const messages = [
      msg("user", "u1"),
      compactBoundary("cb1"),
      compactBoundary("cb2"),
      msg("assistant", "a1"),
      compactBoundary("cb3"),
      msg("assistant", "a2"),
      compactBoundary("cb4"),
      msg("assistant", "a3"),
    ];

    const result = sliceAtCompactAndUserTurnBoundaries(messages, 2, 20);

    expect(result.messages.map((message) => message.uuid)).toEqual([
      "cb3",
      "a2",
      "cb4",
      "a3",
    ]);
    expect(result.pagination).toMatchObject({
      hasOlderMessages: true,
      returnedMessageCount: 4,
      totalCompactions: 4,
      totalUserTurns: 1,
      truncatedBeforeMessageId: "cb3",
      truncatedBy: "compact_boundary",
    });
  });

  it("uses a smaller recent-turn suffix inside the compact scope", () => {
    const messages = [
      msg("user", "u1"),
      compactBoundary("cb1"),
      msg("user", "u2"),
      compactBoundary("cb2"),
      msg("user", "u3"),
      msg("assistant", "a3"),
      compactBoundary("cb3"),
      msg("user", "u4"),
      msg("assistant", "a4"),
      msg("user", "u5"),
      msg("assistant", "a5"),
    ];

    const result = sliceAtCompactAndUserTurnBoundaries(messages, 2, 2);

    expect(result.messages.map((message) => message.uuid)).toEqual([
      "u4",
      "a4",
      "u5",
      "a5",
    ]);
    expect(result.pagination).toMatchObject({
      hasOlderMessages: true,
      returnedMessageCount: 4,
      totalCompactions: 3,
      totalUserTurns: 5,
      truncatedBeforeMessageId: "u4",
      truncatedBy: "user_turn",
    });
  });

  it("does not let an older tailFrom selector cross compact scope", () => {
    const messages = [
      msg("user", "u1"),
      compactBoundary("cb1"),
      msg("user", "u2"),
      compactBoundary("cb2"),
      msg("user", "u3"),
      compactBoundary("cb3"),
      msg("user", "u4"),
    ];

    const result = sliceAtCompactAndUserTurnBoundaries(messages, 2, 20, "u1");

    expect(result.messages.map((message) => message.uuid)).toEqual([
      "cb2",
      "u3",
      "cb3",
      "u4",
    ]);
    expect(result.pagination.truncatedBeforeMessageId).toBe("cb2");
    expect(result.pagination.truncatedBy).toBe("compact_boundary");
  });

  it("clamps a missing tailFrom to compact scope instead of returning an empty page", () => {
    const messages = [
      msg("user", "u1"),
      compactBoundary("cb1"),
      msg("user", "u2"),
      compactBoundary("cb2"),
      msg("user", "u3"),
      compactBoundary("cb3"),
      msg("user", "u4"),
    ];

    const result = sliceAtCompactAndUserTurnBoundaries(
      messages,
      2,
      20,
      "missing",
    );

    expect(result.messages.map((message) => message.uuid)).toEqual([
      "cb2",
      "u3",
      "cb3",
      "u4",
    ]);
    expect(result.pagination).toMatchObject({
      hasOlderMessages: true,
      truncatedBeforeMessageId: "cb2",
      truncatedBy: "compact_boundary",
    });
  });
});
