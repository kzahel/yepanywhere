import type { InputRequest } from "@yep-anywhere/shared";
import { expect, it } from "vitest";
import {
  assertAnswers,
  canRespond,
} from "../../src/core-api/request-answers.js";

const asking = (questions: unknown): InputRequest => ({
  id: "r",
  sessionId: "s",
  type: "question",
  prompt: "",
  timestamp: "",
  toolInput: { questions },
});
const plain = { id: "a", question: "A?" };

it.each([
  ["a secret", { id: "b", isSecret: true }],
  ["a secret without a key", { isSecret: true }],
  ["a secret under an unreadable flag", { id: "b", isSecret: "yes" }],
  ["an empty id and no text", { id: "" }],
  ["an empty id and empty text", { id: "", question: "" }],
  ["a key that is no text", { id: 7 }],
  ["no entry", null],
  ["text for an entry", "B?"],
])("leaves a request to the user when one part has %s", (_, part) => {
  expect(canRespond(asking([part]))).toBe(false);
  expect(canRespond(asking([plain, part]))).toBe(false);
  expect(canRespond(asking([part, plain]))).toBe(false);
});

it("leaves a request without readable parts to the user", () => {
  for (const questions of [undefined, [], {}, "A?"])
    expect(canRespond(asking(questions))).toBe(false);
});

it("goes by a question's text where its id is empty", () => {
  const request = asking([plain, { id: "", question: "B?" }]);
  expect(canRespond(request)).toBe(true);
  const settle = (answers: Record<string, string>) => () =>
    assertAnswers(request, { response: "approve", answers });
  expect(settle({ a: "x", "B?": "y" })).not.toThrow();
  expect(settle({ a: "x", "": "y" })).toThrow("Give one answer");
});
