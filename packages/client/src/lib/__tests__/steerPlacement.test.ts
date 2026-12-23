import { describe, expect, it } from "vitest";
import type { Message } from "../../types";
import { getSteerTiming, placeSteersWhereReceived } from "../steerPlacement";

const at = (seconds: number) =>
  new Date(Date.UTC(2026, 11, 23, 6, 0, seconds)).toISOString();
const says = (id: string, seconds: number, text: string): Message =>
  ({
    type: "assistant",
    uuid: id,
    timestamp: at(seconds),
    message: { role: "assistant", content: [{ type: "text", text }] },
  }) as Message;
const result = (id: string, seconds: number): Message =>
  ({
    type: "user",
    uuid: id,
    timestamp: at(seconds),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }],
    },
  }) as Message;
const steer = (
  id: string,
  sent: number,
  received: number,
  after?: string,
): Message =>
  ({
    type: "user",
    id,
    timestamp: at(sent),
    deferredSource: "queue-operation",
    queueDeliveredAt: at(received),
    queueDeliveredAfterId: after,
    message: { role: "user", content: id },
  }) as Message;
const order = (messages: readonly Message[]) =>
  messages.map((message) => message.uuid ?? message.id);

describe("placeSteersWhereReceived", () => {
  const rows = (after?: string) => [
    says("seen", 1, "I will write the tests."),
    steer("killed", 10, 50, after),
    steer("was that you", 14, 50, after),
    result("tests", 20),
    steer("what caused this", 40, 50, after),
    result("typecheck", 49),
    says("answer", 52, "I ran nothing that signals processes."),
  ];
  const received = [
    "seen",
    "tests",
    "typecheck",
    "killed",
    "was that you",
    "what caused this",
    "answer",
  ];

  it("puts steers above the reply that answers them, in send order", () => {
    expect(order(placeSteersWhereReceived(rows("typecheck")))).toEqual(
      received,
    );
  });

  it("falls back to delivery time when the window lacks the anchor", () => {
    expect(order(placeSteersWhereReceived(rows("not loaded")))).toEqual(
      received,
    );
    expect(order(placeSteersWhereReceived(rows()))).toEqual(received);
  });

  it("keeps when a moved steer was sent and what its sender had seen", () => {
    const placed = placeSteersWhereReceived(rows("typecheck"));
    expect(getSteerTiming([placed[3]!])).toEqual({
      sentAt: at(10),
      receivedAt: at(50),
      hadSeen: "I will write the tests.",
    });
  });

  it("leaves undelivered and already adjacent messages untouched", () => {
    const waiting = { ...steer("waiting", 10, 0), queueDeliveredAt: undefined };
    const messages = [
      says("seen", 1, "Working."),
      steer("one", 10, 12),
      steer("two", 11, 12),
      says("answer", 13, "Done."),
      waiting as Message,
      result("later", 20),
    ];
    expect(placeSteersWhereReceived(messages)).toBe(messages);
  });

  it("keeps a moved steer's identity while the reply streams", () => {
    const first = rows("typecheck");
    const next = [...first, says("more", 60, "More.")];
    const find = (messages: Message[]) =>
      placeSteersWhereReceived(messages).find((m) => m.id === "killed");
    expect(find(next)).toBe(find(first));
  });
});
