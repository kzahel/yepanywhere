// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useMultiHostInboxSources } from "../../hooks/useMultiHostInboxSources";
import {
  countMultiHostInbox,
  mergeMultiHostInbox,
  mergeMultiHostRecentSessions,
  multiHostSessionPath,
  selectDefaultWorkspaceHost,
} from "../multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../multiHostWorkspace";
import { resetSourceRuntimeRegistryForTests } from "../sourceRuntime";
import {
  inboxItem,
  makeHostState,
  reportInbox,
} from "./multiHostWorkspaceFixtures";

afterEach(() => {
  resetSourceRuntimeRegistryForTests();
});

describe("merged multi-host Inbox selectors", () => {
  it("keeps colliding project and session ids on different hosts distinct", () => {
    const alpha = makeHostState("alpha", { hostIdentity: { icon: "💻" } });
    const beta = makeHostState("beta");
    const shared = {
      projectId: "same-project",
      updatedAt: "2026-12-06T09:00:00Z",
    };
    const sections = mergeMultiHostInbox([
      {
        host: alpha,
        inbox: { ...emptyInbox(), needsAttention: [inboxItem("s1", shared)] },
      },
      {
        host: beta,
        inbox: { ...emptyInbox(), needsAttention: [inboxItem("s1", shared)] },
      },
    ]);

    const rows = sections.needsAttention;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    expect(
      rows.map((row) => [row.hostId, row.hostIcon, row.relayUsername]),
    ).toEqual([
      ["host-alpha", "💻", "alpha"],
      ["host-beta", null, "beta"],
    ]);
    expect(
      rows.map((row) =>
        multiHostSessionPath(row.relayUsername, row.projectId, row.sessionId),
      ),
    ).toEqual([
      "/-/relay/alpha/projects/same-project/sessions/s1",
      "/-/relay/beta/projects/same-project/sessions/s1",
    ]);
  });

  it("merges every tier newest first with host and session tie-breakers", () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    const at = (iso: string) => ({ updatedAt: iso });
    const sections = mergeMultiHostInbox([
      {
        host: beta,
        inbox: {
          ...emptyInbox(),
          active: [
            inboxItem("b-old", at("2026-12-06T08:00:00Z")),
            inboxItem("b-bg", {
              ...at("2026-12-06T08:30:00Z"),
              providerPhase: { phase: "background" } as never,
            }),
          ],
          unread24h: [inboxItem("b-unread", at("2026-12-05T08:00:00Z"))],
        },
      },
      {
        host: alpha,
        inbox: {
          ...emptyInbox(),
          active: [
            inboxItem("a-new", at("2026-12-06T11:00:00Z")),
            inboxItem("a-tie", at("2026-12-06T08:00:00Z")),
          ],
          recentActivity: [inboxItem("a-recent", at("2026-12-06T07:00:00Z"))],
        },
      },
    ]);

    expect(sections.active.map((row) => row.sessionId)).toEqual([
      "a-new",
      "a-tie",
      "b-old",
    ]);
    expect(sections.background.map((row) => row.sessionId)).toEqual(["b-bg"]);
    expect(sections.recentActivity.map((row) => row.sessionId)).toEqual([
      "a-recent",
    ]);
    expect(sections.unread24h.map((row) => row.sessionId)).toEqual([
      "b-unread",
    ]);
  });

  it("filters to one host and counts attention per host", () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    const sources = [
      {
        host: alpha,
        inbox: {
          ...emptyInbox(),
          needsAttention: [inboxItem("a1"), inboxItem("a2")],
          active: [inboxItem("a3")],
        },
      },
      {
        host: beta,
        inbox: { ...emptyInbox(), needsAttention: [inboxItem("b1")] },
      },
    ];

    const filtered = mergeMultiHostInbox(sources, "host-beta");
    expect(filtered.needsAttention.map((row) => row.hostId)).toEqual([
      "host-beta",
    ]);
    expect(filtered.active).toEqual([]);

    const totals = countMultiHostInbox(sources);
    expect(totals.needsAttention).toBe(3);
    expect(totals.total).toBe(4);
    expect(totals.byHost.get("host-alpha")).toEqual({
      needsAttention: 2,
      total: 3,
    });
  });

  it("merges recent sessions across hosts keyed by source", () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    const record = (id: string, updatedAt: string) => ({
      id,
      projectId: "p",
      updatedAt,
      observedAt: 1,
    });
    const merged = mergeMultiHostRecentSessions([
      { host: alpha, records: [record("s1", "2026-12-06T08:00:00Z")] },
      {
        host: beta,
        records: [
          record("s1", "2026-12-06T09:00:00Z"),
          { id: "no-project", observedAt: 1 },
        ],
      },
    ]);
    expect(merged.map((row) => [row.hostId, row.sessionId])).toEqual([
      ["host-beta", "s1"],
      ["host-alpha", "s1"],
    ]);
    expect(merged[0]?.key).not.toBe(merged[1]?.key);
  });

  it("prefers the filtered, current, then last active connected host", () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    const gamma = makeHostState("gamma", { status: "offline" });
    const hosts = [alpha, beta, gamma];
    expect(selectDefaultWorkspaceHost(hosts, ["host-gamma", "host-beta"])).toBe(
      beta,
    );
    expect(selectDefaultWorkspaceHost(hosts, [null, undefined])).toBe(alpha);
    expect(selectDefaultWorkspaceHost([gamma])).toBeNull();
  });
});

describe("useMultiHostInboxSources", () => {
  it("follows each live host's summary and prunes a host when it is unchecked", () => {
    const alpha = makeHostState("alpha");
    const beta = makeHostState("beta");
    reportInbox(alpha, { needsAttention: [inboxItem("a1")] });
    reportInbox(beta, { active: [inboxItem("b1")] });

    const { result, rerender } = renderHook(
      ({ hosts }: { hosts: readonly MultiHostWorkspaceHostState[] }) =>
        useMultiHostInboxSources(hosts),
      { initialProps: { hosts: [alpha, beta] } },
    );
    const sessionIds = () =>
      result.current.map((source) => [
        source.host.hostId,
        source.inbox.needsAttention.map((item) => item.sessionId),
        source.inbox.active.map((item) => item.sessionId),
      ]);
    expect(sessionIds()).toEqual([
      ["host-alpha", ["a1"], []],
      ["host-beta", [], ["b1"]],
    ]);

    // A background tier transition on one host arrives without a reload.
    act(() => {
      reportInbox(beta, { needsAttention: [inboxItem("b1")] });
    });
    expect(sessionIds()).toEqual([
      ["host-alpha", ["a1"], []],
      ["host-beta", ["b1"], []],
    ]);

    // Unchecking removes the host from the pool snapshot at once.
    rerender({ hosts: [alpha] });
    expect(sessionIds()).toEqual([["host-alpha", ["a1"], []]]);

    // Offline hosts contribute nothing even while their store remains.
    rerender({ hosts: [{ ...alpha, status: "offline", runtime: null }] });
    expect(result.current).toEqual([]);
  });
});

function emptyInbox() {
  return {
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
  };
}
