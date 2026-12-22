import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId, type ClaudeSessionEntry } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Principal } from "../../src/auth/principal.js";
import {
  deliveredUserTurns,
  MAX_DELIVERED_USER_TURNS,
  withRecordedUserTurn,
} from "../../src/metadata/non-human-user-turn.js";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../../src/metadata/SessionMetadataService.js";
import { convertClaudeMessage } from "../../src/sessions/claude-message-conversion.js";
import { collectVisibleClaudeEntries } from "../../src/sessions/claude-messages.js";
import { projectDeliveredTurnSenders } from "../../src/sessions/delivered-turn-senders.js";
import type { Message } from "../../src/supervisor/types.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

let dataDir: string;
let service: SessionMetadataService;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "delivered-senders-"));
  service = createTestSessionMetadataService(dataDir);
  await service.initialize();
});

afterEach(async () => {
  closeTestDiscoveryDatabases();
  await rm(dataDir, { recursive: true });
});

const turn = (messageId: string, sourceSessionId: string, second = 0) => ({
  messageId,
  sourceSessionId,
  timestamp: new Date(Date.UTC(2026, 8, 14, 12, 0, second)).toISOString(),
});

const userRow = (uuid: string, extra: Record<string, unknown> = {}): Message =>
  ({
    type: "user",
    uuid,
    message: { role: "user", content: "hello" },
    ...extra,
  }) as Message;

const superuser: Principal = { kind: "superuser" };
const limited = { kind: "limited", username: "lana" } as Principal;

function read(
  messages: Message[],
  principal = superuser,
  publicShare = false,
): Message[] {
  projectDeliveredTurnSenders(messages, {
    sessionId: "receiver",
    service,
    principal,
    publicShare,
  });
  return messages;
}

const senders = (messages: Message[]) =>
  messages.map((message) => message.deliveredBySession);

it("attributes every delivery after a restart, not only the latest receipt", async () => {
  await service.recordNonHumanUserTurn("receiver", turn("first", "alpha", 0));
  await service.recordNonHumanUserTurn("receiver", turn("second", "beta", 1));
  await service.acknowledgeNonHumanUserTurn("receiver", "second");
  // An unrelated update rebuilds the stored record field by field.
  await service.setTitle("receiver", "Receiver");
  await service.setTitle("alpha", "Alpha review");
  await service.setWorkingProject(
    "beta",
    toUrlProjectId("/tmp/beta"),
    undefined,
  );

  service = createTestSessionMetadataService(dataDir);
  await service.initialize();
  expect(
    senders(
      read([
        userRow("first"),
        userRow("typed-by-hand"),
        userRow("second"),
        { ...userRow("first"), type: "assistant" },
      ]),
    ),
  ).toEqual([
    { sessionId: "alpha", title: "Alpha review" },
    undefined,
    { sessionId: "beta", projectId: toUrlProjectId("/tmp/beta") },
    undefined,
  ]);
});

it("matches the contributing inputs of a grouped native row", async () => {
  await service.recordNonHumanUserTurn("receiver", turn("input-b", "alpha"));
  expect(
    senders(
      read([userRow("native", { inputMessageIds: ["input-a", "input-b"] })]),
    ),
  ).toEqual([{ sessionId: "alpha" }]);
});

it("moves acknowledged and superseded turns to their durable ids without touching the receipt", async () => {
  await service.recordNonHumanUserTurn("receiver", turn("live-1", "alpha", 0));
  await service.recordNonHumanUserTurn("receiver", turn("live-2", "beta", 1));
  await service.acknowledgeNonHumanUserTurn("receiver", "live-2");
  for (const [live, durable] of [
    ["live-1", "conv:step-1"],
    ["live-2", "conv:step-2"],
  ] as const)
    expect(
      await service.resolveNonHumanUserTurnMessageId("receiver", live, durable),
    ).toBe(false);

  expect(
    senders(read([userRow("conv:step-1"), userRow("conv:step-2")])),
  ).toEqual([{ sessionId: "alpha" }, { sessionId: "beta" }]);
  expect(service.getPendingNonHumanUserTurn("receiver")).toBeUndefined();
  expect(
    deliveredUserTurns(service.getMetadata("receiver")).map(
      ({ messageId }) => messageId,
    ),
  ).toEqual(["conv:step-1", "conv:step-2"]);
});

it("keeps the sender of a receipt saved before the history existed", () => {
  const legacy: SessionMetadata = {
    nonHumanUserTurn: { ...turn("legacy", "alpha", 0), acknowledged: true },
  };
  expect(deliveredUserTurns(legacy)).toEqual([turn("legacy", "alpha", 0)]);
  expect(
    deliveredUserTurns(withRecordedUserTurn(legacy, turn("next", "beta", 1))),
  ).toEqual([turn("legacy", "alpha", 0), turn("next", "beta", 1)]);
});

it("bounds the history to its newest turns and ignores replays", () => {
  let metadata: SessionMetadata = {};
  for (let index = 0; index < MAX_DELIVERED_USER_TURNS + 5; index += 1)
    metadata = withRecordedUserTurn(
      metadata,
      turn(`turn-${index}`, "alpha", index),
    );
  expect(metadata.deliveredUserTurns).toHaveLength(MAX_DELIVERED_USER_TURNS);
  expect(metadata.deliveredUserTurns?.[0]?.messageId).toBe("turn-5");
  expect(withRecordedUserTurn(metadata, turn("turn-10", "alpha", 10))).toBe(
    metadata,
  );
});

it("withholds senders from limited users and public shares, including live echoes", async () => {
  await service.recordNonHumanUserTurn("receiver", turn("first", "alpha"));
  const echo = () =>
    userRow("first", {
      messageMetadata: { deliveryIntent: "steer", sourceSessionId: "alpha" },
    });
  for (const messages of [
    read([echo()], limited),
    read([echo()], superuser, true),
  ]) {
    expect(JSON.stringify(messages)).not.toContain("alpha");
    expect(messages[0]?.messageMetadata).toEqual({ deliveryIntent: "steer" });
  }
});

it("attributes a Claude mid-turn queue-operation steer by its removal commandUuid", async () => {
  const commandUuid = "66b9ecbb-9696-4f2d-a193-8a4eba428f17";
  await service.recordNonHumanUserTurn("receiver", turn(commandUuid, "alpha"));
  await service.setTitle("alpha", "Supervisor session");

  const entries: ClaudeSessionEntry[] = [
    {
      type: "user",
      uuid: "u1",
      parentUuid: null,
      isSidechain: false,
      userType: "external",
      cwd: "/tmp/receiver",
      version: "2.1.353",
      sessionId: "receiver",
      timestamp: "2026-12-22T07:00:00.000Z",
      message: { role: "user", content: "Initial task" },
    },
    {
      type: "queue-operation",
      operation: "enqueue",
      sessionId: "receiver",
      timestamp: "2026-12-22T07:24:37.660Z",
      content: "Prioritize finishing the gate now.",
    },
    {
      type: "queue-operation",
      operation: "remove",
      sessionId: "receiver",
      timestamp: "2026-12-22T07:32:09.190Z",
      content: "Prioritize finishing the gate now.",
      reason: "absorbed_mid_turn",
      commandUuid,
    },
  ];
  const { entries: visible, orphanedToolUses } =
    collectVisibleClaudeEntries(entries);
  const messages = visible.map((raw, index) =>
    convertClaudeMessage(raw, index, orphanedToolUses),
  );
  read(messages);

  const steered = messages.find((m) => m.deferredSource === "queue-operation");
  expect(steered?.inputMessageIds).toEqual([commandUuid]);
  expect(steered?.deliveredBySession).toEqual({
    sessionId: "alpha",
    title: "Supervisor session",
  });
});
