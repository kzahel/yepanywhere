import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import {
  extractDurableUserTurnIdentity,
  mergeBufferedUserInputIds,
} from "../../src/supervisor/non-human-user-turn.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

let dataDir: string;
let service: SessionMetadataService;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "non-human-turn-"));
  service = createTestSessionMetadataService(dataDir);
  await service.initialize();
});

afterEach(async () => {
  closeTestDiscoveryDatabases();
  await rm(dataDir, { recursive: true });
});

it("persists a delivered turn and its acknowledgement across restarts", async () => {
  const turn = {
    messageId: "delivered-turn",
    timestamp: "2026-09-14T12:00:00.000Z",
    sourceSessionId: "sender",
  };
  await service.recordNonHumanUserTurn("receiver", turn);
  await service.setTitle("receiver", "Working session");
  const restored = createTestSessionMetadataService(dataDir);
  await restored.initialize();
  expect(restored.getPendingNonHumanUserTurn("receiver")).toEqual(turn);
  expect(
    await restored.acknowledgeNonHumanUserTurn("receiver", turn.messageId),
  ).toBe(true);
  const reopened = createTestSessionMetadataService(dataDir);
  await reopened.initialize();
  expect(reopened.getPendingNonHumanUserTurn("receiver")).toBeUndefined();
  await reopened.recordNonHumanUserTurn("receiver", turn);
  expect(reopened.getPendingNonHumanUserTurn("receiver")).toBeUndefined();
});

it("keeps a newer delivery pending when an older turn is visited or replayed", async () => {
  const first = {
    messageId: "first",
    timestamp: "2026-09-14T12:00:00.000Z",
    sourceSessionId: "sender",
  };
  const second = {
    ...first,
    messageId: "second",
    timestamp: "2026-09-14T12:00:01.000Z",
  };
  await service.recordNonHumanUserTurn("receiver", first);
  await service.recordNonHumanUserTurn("receiver", second);
  expect(
    await service.acknowledgeNonHumanUserTurn("receiver", first.messageId),
  ).toBe(false);
  await service.recordNonHumanUserTurn("receiver", first);
  expect(service.getPendingNonHumanUserTurn("receiver")).toEqual(second);
});

it("upgrades a pending delivery to its verified durable message id without clobbering acknowledged or newer turns", async () => {
  const first = {
    messageId: "live-uuid-1",
    timestamp: "2026-09-14T12:00:00.000Z",
    sourceSessionId: "sender",
  };
  await service.recordNonHumanUserTurn("receiver", first);
  expect(
    await service.resolveNonHumanUserTurnMessageId(
      "receiver",
      "live-uuid-1",
      "conv-1:step-354",
    ),
  ).toBe(true);
  const restored = createTestSessionMetadataService(dataDir);
  await restored.initialize();
  expect(restored.getPendingNonHumanUserTurn("receiver")).toEqual({
    ...first,
    messageId: "conv-1:step-354",
  });

  // Acknowledged turns must not be re-opened by a late durable-id resolution.
  expect(
    await restored.acknowledgeNonHumanUserTurn("receiver", "conv-1:step-354"),
  ).toBe(true);
  expect(
    await restored.resolveNonHumanUserTurnMessageId(
      "receiver",
      "conv-1:step-354",
      "conv-1:step-999",
    ),
  ).toBe(false);
  expect(restored.getPendingNonHumanUserTurn("receiver")).toBeUndefined();

  // Stale input ids must not overwrite a newer delivery.
  const second = {
    messageId: "live-uuid-2",
    timestamp: "2026-09-14T12:01:00.000Z",
    sourceSessionId: "sender",
  };
  await restored.recordNonHumanUserTurn("receiver", second);
  expect(
    await restored.resolveNonHumanUserTurnMessageId(
      "receiver",
      "live-uuid-1",
      "conv-1:step-354",
    ),
  ).toBe(false);
  expect(restored.getPendingNonHumanUserTurn("receiver")).toEqual(second);
});

it("extracts durable user turn identity and merges aliases onto buffered user echoes", () => {
  const buffered: SDKMessage[] = [
    {
      type: "user",
      uuid: "live-uuid-1",
      message: { role: "user", content: "hello" },
    },
  ];
  const update = {
    type: "user",
    uuid: "live-uuid-1",
    inputMessageIds: ["conv-1:step-354"],
    durableMessageId: "conv-1:step-354",
    message: { role: "user", content: "hello" },
  };
  expect(extractDurableUserTurnIdentity(update)).toEqual({
    inputMessageId: "live-uuid-1",
    durableMessageId: "conv-1:step-354",
  });
  expect(mergeBufferedUserInputIds([buffered], update)).toBe(true);
  expect(buffered[0]?.inputMessageIds).toEqual(["conv-1:step-354"]);
});
