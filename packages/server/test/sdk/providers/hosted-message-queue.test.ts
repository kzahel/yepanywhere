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

it("replaces an unread message only when the worker still has it", async () => {
  const answers: ((replaced: boolean) => void)[] = [];
  const queue = new HostedMessageQueue(
    0,
    () => {},
    <T>() =>
      new Promise<T>((resolve) => answers.push(resolve as (typeof answers)[0])),
    undefined,
    { queueReplace: true },
  );
  const read: string[] = [];
  queue.subscribeYielded((messages) => {
    read.push(...messages.map(({ text }) => text));
  });
  const turn = { text: "one two", uuid: "1", tempIds: ["one", "two"] };
  queue.push(turn);

  // The provider reads it just before the worker gets the request.
  const late = queue.replaceUnread(turn, {
    text: "one",
    uuid: "2",
    tempId: "one",
  });
  queue.notifyYielded(["1"]);
  queue.removeAccepted(["1"]);
  answers.shift()!(false);
  expect(await late).toBe(false);
  expect(queue.findUnread("one")).toBeUndefined();

  // The provider reads the rest before the worker's answer arrives.
  queue.push(turn);
  const rest = { text: "one", uuid: "3", tempId: "one" };
  const replaced = queue.replaceUnread(turn, rest);
  queue.removeAccepted(["1"]);
  queue.notifyYielded(["3"]);
  answers.shift()!(true);
  expect(await replaced).toBe(true);
  queue.removeAccepted(["3"]);
  expect(read).toEqual(["one two", "one"]);
  expect(queue.findUnread("one")).toBeUndefined();
});

it("does not split a joined message in a worker that cannot confirm it", async () => {
  const sent: unknown[] = [];
  const queue = new HostedMessageQueue(
    0,
    (message) => sent.push(message),
    () => Promise.reject(new Error("unexpected")),
  );
  const turn = { text: "one two", uuid: "1", tempIds: ["one", "two"] };
  queue.push(turn);
  sent.length = 0;
  expect(await queue.replaceUnread(turn, { text: "one", uuid: "2" })).toBe(
    false,
  );
  expect(sent).toEqual([]);
  expect(await queue.replaceUnread(turn)).toBe(true);
  expect(sent).toEqual([{ type: "removeQueued", tempId: "one" }]);
});
