import { describe, expect, it } from "vitest";
import {
  BOSS_MEMBERS_PREFIX,
  BOSS_SECTION_KEY,
  compareNestedCreatedSessions,
  nestCreatedSidebarSessions,
  readProviderChildRouteFromPathname,
  type SidebarNestableSession,
} from "../sidebarCreatedSessionNesting";

function makeSession(
  id: string,
  overrides: Partial<SidebarNestableSession> = {},
): SidebarNestableSession {
  return {
    id,
    projectId: "proj-1",
    projectName: "Repo",
    title: `Session ${id}`,
    updatedAt: "2026-12-18T12:00:00.000Z",
    ownership: { owner: "none" },
    provider: "claude",
    ...overrides,
  };
}

describe("nestCreatedSidebarSessions", () => {
  it("returns sections untouched when disabled", () => {
    const parent = makeSession("parent");
    const child = makeSession("child", { createdBySessionId: "parent" });
    const sections = {
      starred: [],
      recent: [parent, child],
      older: [],
      groupSessionLists: { "api:worker": [child] },
    };

    const result = nestCreatedSidebarSessions(sections, false);

    expect(result.recent).toBe(sections.recent);
    expect(result.groupSessionLists).toBe(sections.groupSessionLists);
    expect(result.createdChildrenByParentId.size).toBe(0);
    expect(result.parentIdByChildId.size).toBe(0);
  });

  it("neither nests a boss in an ordinary section nor gives it children", () => {
    const recent = [
      makeSession("starter"),
      makeSession("boss", { createdBySessionId: "starter" }),
      makeSession("taken-off", { createdBySessionId: "boss" }),
    ];
    const result = nestCreatedSidebarSessions(
      { starred: [], recent, older: [], groupSessionLists: {} },
      true,
      new Set(["boss"]),
    );
    expect(result.recent).toEqual(recent);
    expect(result.parentIdByChildId.size).toBe(0);
  });

  it("leaves what a boss holds to its roster", () => {
    const boss = makeSession("boss", { createdBySessionId: "starter" });
    const worker = makeSession("worker", { createdBySessionId: "boss" });
    const result = nestCreatedSidebarSessions(
      {
        starred: [],
        recent: [
          makeSession("starter"),
          makeSession("taken-off", { createdBySessionId: "boss" }),
          makeSession("helper", { createdBySessionId: "worker" }),
        ],
        older: [],
        groupSessionLists: {
          [BOSS_SECTION_KEY]: [boss],
          [`${BOSS_MEMBERS_PREFIX}boss`]: [worker],
        },
      },
      true,
      new Set(["boss"]),
    );
    expect(result.groupSessionLists[BOSS_SECTION_KEY]).toEqual([boss]);
    expect(result.groupSessionLists[`${BOSS_MEMBERS_PREFIX}boss`]).toEqual([
      worker,
    ]);
    expect(result.recent.map(({ id }) => id)).toEqual(["starter", "taken-off"]);
    expect([...result.parentIdByChildId]).toEqual([["helper", "worker"]]);
  });

  it("nests non-starred children under visible creators across sections and omits them from top-level", () => {
    const starredParent = makeSession("parent-starred", { isStarred: true });
    const recentParent = makeSession("parent-recent");
    const categoryParent = makeSession("parent-cat", {
      sidebarCategory: "Ops",
    });
    const recentChild = makeSession("child-recent", {
      createdBySessionId: "parent-starred",
      updatedAt: "2026-12-18T12:05:00.000Z",
    });
    const apiChild = makeSession("child-api", {
      apiClient: "supervisor",
      createdBySessionId: "parent-recent",
      updatedAt: "2026-12-18T12:04:00.000Z",
    });
    const olderChild = makeSession("child-older", {
      createdBySessionId: "parent-cat",
      updatedAt: "2026-12-10T12:00:00.000Z",
    });
    const orphanChild = makeSession("child-orphan", {
      createdBySessionId: "missing-parent",
    });

    const result = nestCreatedSidebarSessions(
      {
        starred: [starredParent],
        recent: [recentParent, recentChild, orphanChild],
        older: [olderChild],
        groupSessionLists: {
          "category:Ops": [categoryParent],
          "api:supervisor": [apiChild],
        },
      },
      true,
    );

    expect(result.starred.map((s) => s.id)).toEqual(["parent-starred"]);
    expect(result.recent.map((s) => s.id)).toEqual([
      "parent-recent",
      "child-orphan",
    ]);
    expect(result.older).toEqual([]);
    expect(result.groupSessionLists["category:Ops"]?.map((s) => s.id)).toEqual([
      "parent-cat",
    ]);
    expect(result.groupSessionLists["api:supervisor"]).toEqual([]);

    expect(
      result.createdChildrenByParentId.get("parent-starred")?.map((s) => s.id),
    ).toEqual(["child-recent"]);
    expect(
      result.createdChildrenByParentId.get("parent-recent")?.map((s) => s.id),
    ).toEqual(["child-api"]);
    expect(
      result.createdChildrenByParentId.get("parent-cat")?.map((s) => s.id),
    ).toEqual(["child-older"]);
    expect(result.parentIdByChildId.get("child-api")).toBe("parent-recent");
    expect(result.parentIdByChildId.has("child-orphan")).toBe(false);
  });

  it("keeps starred children visible in Starred while allowing them to parent non-starred descendants", () => {
    const root = makeSession("root");
    const starredChild = makeSession("starred-child", {
      isStarred: true,
      createdBySessionId: "root",
    });
    const grandChild = makeSession("grand-child", {
      createdBySessionId: "starred-child",
    });

    const result = nestCreatedSidebarSessions(
      {
        starred: [starredChild],
        recent: [root, grandChild],
        older: [],
        groupSessionLists: {},
      },
      true,
    );

    expect(result.starred.map((s) => s.id)).toEqual(["starred-child"]);
    expect(result.recent.map((s) => s.id)).toEqual(["root"]);
    expect(result.createdChildrenByParentId.has("root")).toBe(false);
    expect(
      result.createdChildrenByParentId.get("starred-child")?.map((s) => s.id),
    ).toEqual(["grand-child"]);
  });

  it("enforces a 1-level nesting cap by flattening deeper acyclic chains under the top-level ancestor", () => {
    const a = makeSession("a");
    const b = makeSession("b", {
      createdBySessionId: "a",
      updatedAt: "2026-12-18T12:01:00.000Z",
    });
    const c = makeSession("c", {
      createdBySessionId: "b",
      updatedAt: "2026-12-18T12:02:00.000Z",
    });
    const d = makeSession("d", {
      createdBySessionId: "c",
      updatedAt: "2026-12-18T12:03:00.000Z",
    });

    const result = nestCreatedSidebarSessions(
      {
        starred: [],
        recent: [a, b, c, d],
        older: [],
        groupSessionLists: {},
      },
      true,
    );

    expect(result.recent.map((s) => s.id)).toEqual(["a"]);
    expect(result.createdChildrenByParentId.get("a")?.map((s) => s.id)).toEqual(
      ["d", "c", "b"],
    );
    expect(result.createdChildrenByParentId.has("b")).toBe(false);
    expect(result.createdChildrenByParentId.has("c")).toBe(false);
  });

  it("handles reflexive edges and cycles safely without hiding any session", () => {
    const selfLoop = makeSession("self", { createdBySessionId: "self" });
    const cycA = makeSession("cyc-a", { createdBySessionId: "cyc-b" });
    const cycB = makeSession("cyc-b", { createdBySessionId: "cyc-a" });
    const tri1 = makeSession("tri-1", { createdBySessionId: "tri-2" });
    const tri2 = makeSession("tri-2", { createdBySessionId: "tri-3" });
    const tri3 = makeSession("tri-3", { createdBySessionId: "tri-1" });
    const tail = makeSession("tail", { createdBySessionId: "tri-2" });

    const result = nestCreatedSidebarSessions(
      {
        starred: [],
        recent: [selfLoop, cycA, cycB, tri1, tri2, tri3, tail],
        older: [],
        groupSessionLists: {},
      },
      true,
    );

    expect(result.recent.map((s) => s.id)).toEqual([
      "self",
      "cyc-a",
      "cyc-b",
      "tri-1",
      "tri-2",
      "tri-3",
    ]);
    expect(
      result.createdChildrenByParentId.get("tri-2")?.map((s) => s.id),
    ).toEqual(["tail"]);
    expect(result.createdChildrenByParentId.has("self")).toBe(false);
    expect(result.createdChildrenByParentId.has("cyc-a")).toBe(false);
    expect(result.createdChildrenByParentId.has("cyc-b")).toBe(false);
  });

  it("sorts nested children active-first: approval/question -> in-turn/waiting -> unread -> idle, updatedAt desc", () => {
    const parent = makeSession("parent");
    const idleOld = makeSession("idle-old", {
      createdBySessionId: "parent",
      updatedAt: "2026-12-18T10:00:00.000Z",
    });
    const idleNew = makeSession("idle-new", {
      createdBySessionId: "parent",
      updatedAt: "2026-12-18T12:30:00.000Z",
    });
    const unread = makeSession("unread", {
      createdBySessionId: "parent",
      hasUnread: true,
      updatedAt: "2026-12-18T11:00:00.000Z",
    });
    const waiting = makeSession("waiting", {
      createdBySessionId: "parent",
      activity: "in-turn",
      providerPhase: { phase: "waiting", workCount: 1 },
      updatedAt: "2026-12-18T11:30:00.000Z",
    });
    const running = makeSession("running", {
      createdBySessionId: "parent",
      activity: "in-turn",
      updatedAt: "2026-12-18T11:45:00.000Z",
    });
    const question = makeSession("question", {
      createdBySessionId: "parent",
      pendingInputType: "user-question",
      updatedAt: "2026-12-18T11:10:00.000Z",
    });
    const approval = makeSession("approval", {
      createdBySessionId: "parent",
      pendingInputType: "tool-approval",
      updatedAt: "2026-12-18T11:20:00.000Z",
    });

    const result = nestCreatedSidebarSessions(
      {
        starred: [],
        recent: [
          parent,
          idleOld,
          idleNew,
          unread,
          waiting,
          running,
          question,
          approval,
        ],
        older: [],
        groupSessionLists: {},
      },
      true,
    );

    expect(
      result.createdChildrenByParentId.get("parent")?.map((s) => s.id),
    ).toEqual([
      "approval",
      "question",
      "running",
      "waiting",
      "unread",
      "idle-new",
      "idle-old",
    ]);

    // Inferred inbox-tier activity does not promote an idle row into in-turn.
    const inferred = makeSession("inferred", {
      activity: "in-turn",
      activityInferredFromInboxTier: true,
      updatedAt: "2026-12-18T12:00:00.000Z",
    });
    expect(compareNestedCreatedSessions(unread, inferred)).toBeLessThan(0);
  });

  it("keeps every cycle member top-level even when one cycle member is starred", () => {
    const starredA = makeSession("a", {
      isStarred: true,
      createdBySessionId: "b",
    });
    const recentB = makeSession("b", {
      createdBySessionId: "a",
    });
    const result = nestCreatedSidebarSessions(
      {
        starred: [starredA],
        recent: [recentB],
        older: [],
        groupSessionLists: {},
      },
      true,
    );
    expect(result.starred.map((s) => s.id)).toEqual(["a"]);
    expect(result.recent.map((s) => s.id)).toEqual(["b"]);
    expect(result.createdChildrenByParentId.size).toBe(0);
  });
});

describe("readProviderChildRouteFromPathname", () => {
  it("extracts parent session and agent ids from direct and relay paths", () => {
    expect(
      readProviderChildRouteFromPathname(
        "/projects/p1/sessions/parent-1/agents/child%20agent",
      ),
    ).toEqual({ sessionId: "parent-1", agentId: "child agent" });

    expect(
      readProviderChildRouteFromPathname(
        "/remote/my-host/projects/p1/sessions/parent-2/agents/sub-9",
      ),
    ).toEqual({ sessionId: "parent-2", agentId: "sub-9" });

    expect(
      readProviderChildRouteFromPathname("/projects/p1/sessions/parent-1"),
    ).toBeNull();
  });
});
