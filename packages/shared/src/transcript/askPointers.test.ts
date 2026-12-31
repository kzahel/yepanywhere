import { expect, it } from "vitest";
import {
  askPointer,
  directAnswerKey,
  directAnswersInTurn,
  formatAskPointers,
  formatDirectAnswer,
  parseAskPointer,
  requestPointer,
  splitAskPointers,
  targetAnswerKey,
} from "./askPointers.js";

const ask = askPointer({ messageId: "m:1", index: 0 });
const request = requestPointer("req-1");

it("takes the pointers back out of a news line, wherever the wait stands", () => {
  const line = `async ask: Split [x=1]?${formatAskPointers([ask, request])}`;
  const pointers = [ask, request];
  expect(splitAskPointers(line)).toEqual({
    text: "async ask: Split [x=1]?",
    pointers,
  });
  expect(splitAskPointers(`${line} (waiting since 10:00)`)).toEqual({
    text: "async ask: Split [x=1]? (waiting since 10:00)",
    pointers,
  });
  expect(splitAskPointers("asks: Split [x=1]?")).toEqual({
    text: "asks: Split [x=1]?",
    pointers: [],
  });
  expect(parseAskPointer(ask)).toEqual({
    ask: { messageId: "m:1", index: 0 },
  });
  expect(parseAskPointer(request)).toEqual({ requestId: "req-1" });
});

it("reads direct answers only from YA's own note", () => {
  const line = formatDirectAnswer("session-1234", ask, 'Say "go"\nnow');
  expect(line).toBe(`User answered session- (${ask}): "Say "go" now"`);
  const note = `<ya-boss>\nNews:\n  ${line}\n</ya-boss>\n\nHello`;
  expect([...directAnswersInTurn(note)]).toEqual([
    [directAnswerKey("session-1234", ask), 'Say "go" now'],
  ]);
  expect(directAnswersInTurn(line).size).toBe(0);
});

it("keeps apart two sessions' questions at the same place", () => {
  const lines = ["worker-a", "worker-b"].map((session) =>
    formatDirectAnswer(session, request, `from ${session}`),
  );
  const answers = directAnswersInTurn(
    `<ya-boss>\nNews:\n${lines.join("\n")}\n</ya-boss>`,
  );
  const target = (sessionId: string) =>
    targetAnswerKey({ sessionId, requestId: "req-1" })!;
  expect(answers.get(target("worker-a-full-id"))).toBe("from worker-a");
  expect(answers.get(target("worker-b-full-id"))).toBe("from worker-b");
});
