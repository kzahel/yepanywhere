import {
  type PublicSessionShareResponse,
  type PublicShareDelegationMember,
  type PublicShareHistory,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import { outlineShareMembers } from "../publicShareDelegation";
import {
  applyShareResponse,
  newestShareMessageId,
  prependSharePage,
} from "../publicShareTranscript";

const at = "2026-12-25T00:00:00.000Z";

function reply(
  rows: string[],
  history?: PublicShareHistory,
  mode: "live" | "frozen" = "live",
): PublicSessionShareResponse {
  const projectId = toUrlProjectId("/repo");
  return {
    share: {
      mode,
      title: null,
      createdAt: at,
      updatedAt: at,
      source: { projectId, sessionId: "session-1" },
      history,
    },
    session: {
      id: "session-1",
      projectId,
      title: null,
      fullTitle: null,
      createdAt: at,
      updatedAt: at,
      messageCount: rows.length,
      ownership: { owner: "none" },
      provider: "claude",
      // "id:text"; the text defaults to the id.
      messages: rows.map((row) => {
        const [uuid, text = uuid] = row.split(":");
        return { type: "user", uuid, message: { role: "user", content: text } };
      }) as PublicSessionShareResponse["session"]["messages"],
    },
  };
}

const rowsOf = ({ response }: ReturnType<typeof applyShareResponse>) =>
  response.session.messages.map((message) => {
    const { uuid, message: body } = message as {
      uuid: string;
      message: { content: string };
    };
    return body.content === uuid ? uuid : `${uuid}:${body.content}`;
  });

describe("public share transcript", () => {
  const opened = applyShareResponse(
    null,
    reply(["c", "d"], { olderCursor: "before-c", total: 4 }),
    false,
  );

  it("appends new rows, corrects held ones and keeps its history cursor", () => {
    const next = applyShareResponse(opened, reply(["d:fixed", "e"]), true);
    expect(rowsOf(next)).toEqual(["c", "d:fixed", "e"]);
    expect(next.olderCursor).toBe("before-c");
    expect(newestShareMessageId(next)).toBe("e");
  });

  it("keeps the same rows array when a poll brings nothing new", () => {
    for (const rows of [[], ["d"]]) {
      expect(
        applyShareResponse(opened, reply(rows), true).response.session.messages,
      ).toBe(opened.response.session.messages);
    }
  });

  it("starts over when the server no longer knows the cursor", () => {
    const next = applyShareResponse(
      opened,
      reply(["x", "y"], { replace: true, olderCursor: "before-x" }),
      true,
    );
    expect(rowsOf(next)).toEqual(["x", "y"]);
    expect(next.olderCursor).toBe("before-x");
  });

  it("takes a frozen copy whole and asks for nothing after it", () => {
    const next = applyShareResponse(
      opened,
      reply(["a", "b", "c"], undefined, "frozen"),
      true,
    );
    expect(rowsOf(next)).toEqual(["a", "b", "c"]);
    expect(next.olderCursor).toBeNull();
    expect(newestShareMessageId(next)).toBeUndefined();
  });

  it("puts older pages first until the start is reached", () => {
    const page = prependSharePage(
      opened,
      "before-c",
      reply(["b", "c"], { olderCursor: "before-b" }),
    );
    expect(rowsOf(page)).toEqual(["b", "c", "d"]);
    const start = prependSharePage(page, "before-b", reply(["a"]));
    expect(rowsOf(start)).toEqual(["a", "b", "c", "d"]);
    expect(start.olderCursor).toBeNull();
  });

  it("drops an older page whose window was replaced while it loaded", () => {
    const replaced = applyShareResponse(
      opened,
      reply(["x"], { replace: true, olderCursor: "before-x" }),
      true,
    );
    expect(prependSharePage(replaced, "before-c", reply(["b"]))).toBe(replaced);
  });
});

describe("share member outline", () => {
  const member = (
    key: string,
    kind: PublicShareDelegationMember["kind"],
    parentKey?: string,
  ): PublicShareDelegationMember => ({ key, kind, title: key, parentKey });

  it("nests children and still lists members whose parents form a cycle", () => {
    expect(
      outlineShareMembers([
        member("root", "root"),
        member("grandchild", "subagent", "child"),
        member("orphan", "subagent", "not-included"),
        member("child", "subagent", "root"),
        member("p", "subagent", "q"),
        member("q", "subagent", "p"),
      ]).map(({ member: { key }, depth }) => `${key}@${depth}`),
    ).toEqual(["root@0", "orphan@1", "child@1", "grandchild@2", "p@1", "q@1"]);
  });
});
