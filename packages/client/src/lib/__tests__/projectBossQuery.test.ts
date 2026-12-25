import type { ProjectBossRoster } from "@yep-anywhere/shared";
import { expect, it, vi } from "vitest";
import {
  addToProjectBoss,
  applyProjectBosses,
  endProjectBossPart,
  getProjectBossRoster,
} from "../projectBossQuery";
import { createClientSummaryHostSourceKey } from "../clientSummaryStore";

const fetch = vi.hoisted(() => vi.fn());
vi.mock("../sourceRuntime", () => ({
  getSourceRuntimeRegistry: () => ({
    getOrCreateSourceRuntime: () => ({ transport: { fetch } }),
  }),
}));

const source = createClientSummaryHostSourceKey("boss-query");
const empty: ProjectBossRoster = { enabled: true, bosses: [], members: [] };
const withWorker: ProjectBossRoster = {
  ...empty,
  members: [{ sessionId: "worker", projectId: "p" as never }],
};

it("ignores a change's reply that arrives after a later change's", async () => {
  vi.useFakeTimers({ now: 1000 });
  try {
    let answerAdd!: (roster: ProjectBossRoster) => void;
    fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answerAdd = resolve;
      }),
    );
    const add = addToProjectBoss(source, "worker", "p");
    vi.setSystemTime(2000);
    fetch.mockResolvedValueOnce(empty);
    await endProjectBossPart(source, "worker");
    vi.setSystemTime(3000);
    answerAdd(withWorker);
    await add;
    expect(getProjectBossRoster(source)).toEqual(empty);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the same roster object for an equal reply", () => {
  const kept = getProjectBossRoster(source);
  applyProjectBosses(structuredClone(empty), {
    sourceKey: source,
    requestStartedAt: 5000,
  } as never);
  expect(getProjectBossRoster(source)).toBe(kept);
});
