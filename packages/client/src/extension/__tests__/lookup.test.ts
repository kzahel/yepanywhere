// @vitest-environment node
import type { IssueItem } from "@yep-anywhere/shared";
import { describe, expect, it, vi } from "vitest";
import type { SavedHost } from "../../lib/hostStorage";

const answers = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../hostLinks", () => ({
  withHost: async (
    host: SavedHost,
    use: (connection: { fetch: (path: string) => unknown }) => unknown,
  ) =>
    use({
      fetch: async (path: string) => {
        const answer = answers.get(host.id);
        if (answer instanceof Error) throw answer;
        expect(path).toContain("q=C1%2F");
        // Answers are pages, by offset.
        const offset = Number(
          new URLSearchParams(path.split("?")[1]).get("offset"),
        );
        return (answer as unknown[])[offset / 50];
      },
    }),
}));

const { lookupSlackChannel, sessionPageRoute } = await import("../lookup");

const ID = "dgeameddpnggdeenoekpiaacfghdodch";
const PATH = "/-/relay/kyle/projects/L1VzZXJz%3D/sessions/abc-123";
const ROUTE = {
  relayUsername: "kyle",
  projectId: "L1VzZXJz=",
  sessionId: "abc-123",
};

describe("sessionPageRoute", () => {
  it("reads session pages of this extension and the hosted app only", () => {
    expect(sessionPageRoute(`chrome-extension://${ID}${PATH}`, ID)).toEqual(
      ROUTE,
    );
    expect(
      sessionPageRoute(`https://yepanywhere.com/remote${PATH}?tab=1#x`, ID),
    ).toEqual(ROUTE);
    expect(
      sessionPageRoute(`https://latest.yepanywhere.com${PATH}/files`, ID),
    ).toEqual(ROUTE);
    // Another extension, a lookalike domain, plain http, non-session pages.
    expect(sessionPageRoute(`chrome-extension://other${PATH}`, ID)).toBeNull();
    expect(
      sessionPageRoute(`https://notyepanywhere.com${PATH}`, ID),
    ).toBeNull();
    expect(sessionPageRoute(`http://yepanywhere.com${PATH}`, ID)).toBeNull();
    expect(
      sessionPageRoute(`https://yepanywhere.com/-/relay/kyle/projects/p`, ID),
    ).toBeNull();
    expect(
      sessionPageRoute(
        `https://artifact-${"a".repeat(32)}.yepanywhere.com${PATH}`,
        ID,
      ),
    ).toBeNull();
    expect(sessionPageRoute("not a url", ID)).toBeNull();
  });
});

function item(overrides: Partial<IssueItem>): IssueItem {
  return {
    id: "slack:a.slack.com:C1:1795757632.725849",
    key: "C1/1795757632.725849",
    title: null,
    url: "https://a.slack.com/archives/C1/p1795757632725849",
    provider: "slack",
    kind: "thread",
    sessionCount: 1,
    unresolved: false,
    ...overrides,
  };
}

describe("lookupSlackChannel", () => {
  it("merges a channel's threads across hosts, newest activity first", async () => {
    const hosts = ["a", "b", "c"].map((id) => ({ id }) as SavedHost);
    const older = item({
      id: "slack:a.slack.com:C1:1795000000.000001",
      key: "C1/1795000000.000001",
      lastSessionActivityAt: "2026-11-01T00:00:00Z",
    });
    // An older server matches quotes of the channel's links too, so its first
    // page can hold none of the threads.
    const quotes = Array.from({ length: 50 }, (_, index) =>
      item({ id: `jira:x:Q-${index}`, key: `Q-${index}`, provider: "jira" }),
    );
    answers.set("a", [
      { items: quotes, nextOffset: 50 },
      {
        nextOffset: null,
        items: [
          item({ lastSessionActivityAt: "2026-11-20T00:00:00Z" }),
          older,
          // Another channel whose key merely contains the searched text.
          item({ id: "slack:a.slack.com:C12:1", key: "C12/1795757632.725849" }),
          item({ id: "jira:x:C1-2", key: "C1-2", provider: "jira" }),
          item({ id: "slack:a.slack.com:C1:9", key: "C1/9", sessionCount: 0 }),
        ],
      },
    ]);
    answers.set("b", [
      {
        nextOffset: null,
        items: [
          item({
            sessionCount: 2,
            lastSessionActivityAt: "2026-11-25T00:00:00Z",
          }),
        ],
      },
    ]);
    answers.set("c", new Error("offline"));
    const found = await lookupSlackChannel(
      { team: "T1", channel: "C1" },
      hosts,
    );
    expect(
      found.threads.map((thread) => [thread.key, thread.sessionCount]),
    ).toEqual([
      ["C1/1795757632.725849", 3],
      ["C1/1795000000.000001", 1],
    ]);
    expect(found.threads[0]!.lastSessionActivityAt).toBe(
      "2026-11-25T00:00:00Z",
    );
    expect(found.hosts.map((answer) => answer.status)).toEqual([
      "ok",
      "ok",
      "error",
    ]);
  });
});
