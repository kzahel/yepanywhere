import {
  nativeSessionRef,
  parseNativeSessionId,
  type ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ProviderChildRelationshipService } from "../../src/sessions/ProviderChildRelationshipService.js";
import type { ISessionReader } from "../../src/sessions/types.js";
import { listVerifiedSubagents } from "../../src/sessions/verified-subagents.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";

const child = (
  id: string,
  parentSessionId: string,
  fields: Partial<ProviderChildSessionSummary> = {},
): ProviderChildSessionSummary => ({
  id,
  parentSessionId,
  title: id,
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...fields,
});

function treeReader(tree: Record<string, ProviderChildSessionSummary[]>) {
  return {
    listProviderChildSessions: async (id: string) => tree[id] ?? [],
  } as unknown as ISessionReader;
}

const list = (reader: ISessionReader, limit = 10) =>
  listVerifiedSubagents(
    { reader, nativeSessionId: "top" },
    { publicSessionId: "top", mode: "fresh", limit },
  );

it("follows nesting once, even when records point back up", async () => {
  const { subagents, truncated } = await list(
    treeReader({
      top: [child("a", "top"), child("deep", "top", { spawnDepth: 2 })],
      a: [child("b", "a"), child("top", "a")],
      b: [child("a", "b")],
    }),
  );
  expect(truncated).toBe(false);
  expect(
    subagents.map(({ id, parentSessionId, launchedBy }) => [
      id,
      parentSessionId,
      launchedBy,
    ]),
  ).toEqual([
    ["a", "top", null],
    // Its records give a depth and no launcher, so none is claimed.
    ["deep", "top", undefined],
    ["b", "a", "a"],
  ]);
});

it("stops at the limit and says so", async () => {
  const reader = treeReader({
    top: ["a", "b", "c"].map((id) => child(id, "top")),
  });
  expect(await list(reader, 2)).toMatchObject({
    truncated: true,
    subagents: [{ id: "a" }, { id: "b" }],
  });
  expect((await list(reader, 3)).truncated).toBe(false);
});

it("knows a provider without subagents has none", async () => {
  expect(await list({} as ISessionReader)).toEqual({
    known: true,
    truncated: false,
    subagents: [],
  });
});

it("walks indexed records below the first level", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ya-verified-subagents-"));
  const db = new DiscoverySqliteService({
    dataDir: dir,
    probeNetworkFilesystem: () => undefined,
  });
  const service = new ProviderChildRelationshipService(
    db.getDatabase(),
    "local",
    () => {},
    () => {},
  );
  onTestFinished(async () => {
    await service.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const native = (id: string) =>
    nativeSessionRef("codex", "/native/sessions", parseNativeSessionId(id));
  const tree: Record<string, string[]> = { top: ["a"], a: ["b"], b: [] };
  let partial = false;
  const reader = {
    getProviderChildSource: ({ id }: { id: string }) => ({
      observe: async () => ({
        version: JSON.stringify(tree[id]),
        state: partial && id === "a" ? "partial" : "complete",
        children: (tree[id] ?? []).map((name) => ({
          native: native(name),
          summary: child(name, id),
        })),
      }),
      isCurrent: async () => true,
    }),
  } as unknown as ISessionReader;
  const read = (mode: "accepted-or-cheap" | "fresh" = "accepted-or-cheap") =>
    listVerifiedSubagents(
      { reader, nativeSessionId: "top", native: native("top") },
      { service, publicSessionId: "top", mode, limit: 10 },
    );
  await vi.waitFor(async () =>
    expect(
      (await read()).subagents.map(({ id, launchedBy }) => [id, launchedBy]),
    ).toEqual([
      ["a", null],
      ["b", "a"],
    ]),
  );
  tree.a = ["b", "c"];
  tree.c = [];
  expect(await read("fresh")).toMatchObject({
    known: true,
    subagents: [{ id: "a" }, { id: "b" }, { id: "c" }],
  });
  partial = true;
  expect((await read("fresh")).known).toBe(false);
});
