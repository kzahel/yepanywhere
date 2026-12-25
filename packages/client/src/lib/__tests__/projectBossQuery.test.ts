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
const empty: ProjectBossRoster = {
  enabled: true,
  bosses: [],
  members: [],
  asOf: 2,
};
const withWorker: ProjectBossRoster = {
  ...empty,
  asOf: 1,
  members: [{ sessionId: "worker", projectId: "p" as never }],
};

it("ignores a change's reply that arrives after a later change's", async () => {
  let answerAdd!: (roster: ProjectBossRoster) => void;
  fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      answerAdd = resolve;
    }),
  );
  const add = addToProjectBoss(source, "worker", "p");
  fetch.mockResolvedValueOnce(empty);
  await endProjectBossPart(source, "worker");
  answerAdd(withWorker);
  await add;
  expect(getProjectBossRoster(source)).toEqual(empty);
});

it("keeps the same roster object for an equal reply", () => {
  const kept = getProjectBossRoster(source);
  applyProjectBosses({ ...structuredClone(empty), asOf: 9 }, {
    sourceKey: source,
  } as never);
  expect(getProjectBossRoster(source)).toBe(kept);
});
