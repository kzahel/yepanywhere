import { expect, it } from "vitest";
import { HostedMessageQueue } from "../../../src/sdk/providers/hosted-message-queue.js";

it("still reports the read of a message sent while the worker drains", async () => {
  let answer!: (messages: unknown[]) => void;
  const queue = new HostedMessageQueue(
    0,
    () => {},
    <T>() =>
      new Promise<T>((resolve) => {
        answer = resolve as typeof answer;
      }),
  );
  const read: string[] = [];
  queue.subscribeYielded((messages) => {
    read.push(...messages.map(({ text }) => text));
  });
  queue.push({ text: "drained", uuid: "1" });
  const drain = queue.drainAsync();
  queue.push({ text: "sent meanwhile", uuid: "2" });
  answer([{ text: "drained", uuid: "1" }]);
  await drain;
  expect(queue.depth).toBe(1);
  queue.notifyYielded(["1", "2"]);
  expect(read).toEqual(["sent meanwhile"]);
});
