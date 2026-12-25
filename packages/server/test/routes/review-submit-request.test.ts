import { expect, it } from "vitest";
import { parseReviewSubmitRequest } from "../../src/routes/review-submit-request.js";

const body = { include: ["c1"], target: "new" };

it("reads submission fields only while submissions are enabled", () => {
  const named = { ...body, submissionId: "sub-1", name: "  First pass " };
  expect(parseReviewSubmitRequest(named, true)).toMatchObject({
    submissionId: "sub-1",
    name: "First pass",
  });
  expect(
    parseReviewSubmitRequest({ ...body, submissionId: "not valid" }, false),
  ).toMatchObject({ include: ["c1"], submissionId: undefined });
  expect(parseReviewSubmitRequest(named, false)).toEqual({
    error: "name requires submissionId",
  });
});

it.each([
  [{ include: [] }, "include must be a non-empty string array"],
  [{ include: ["c1", 2] }, "include must be a non-empty string array"],
  [{ target: undefined }, "target must be 'new' or a session id"],
  [{ newSession: { provider: "nope" } }, "Invalid new-session settings"],
  [{ newSession: { effort: "extreme" } }, "Invalid new-session settings"],
  [
    { newSession: { thinking: { type: "enabled", budgetTokens: 0 } } },
    "Invalid new-session settings",
  ],
  [
    { target: "session-1", newSession: {} },
    "newSession options apply only to a new session",
  ],
  [{ submissionId: "not valid" }, "Invalid submissionId"],
  [{ submissionId: "sub-1", name: "   " }, "Invalid submission name"],
])("refuses %j", (fields, error) => {
  expect(parseReviewSubmitRequest({ ...body, ...fields }, true)).toEqual({
    error,
  });
});
