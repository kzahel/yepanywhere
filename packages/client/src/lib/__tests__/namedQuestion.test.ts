import { expect, it } from "vitest";
import { findQuestionMeant } from "../namedQuestion";

const session = (...questions: { title: string; askedAt?: string }[]) => ({
  asyncQuestions: {
    questions: questions.map((question, index) => ({
      messageId: "m",
      index,
      age: 0,
      ...question,
    })),
    omitted: false,
  },
});
const LANGUAGES = {
  title:
    'Should I log outputs for the other 47 languages too? Only Korean has a complete, current baseline, so "anything changed?" can\'t be fully answered for the rest. Korean took 49 minutes on this busy host, so all of them would take roughly 40 hours one after another in the background.',
};
const TRAINING = {
  title:
    "Should we also run 2-seed Spot CPT for `ep1_sgd_joint_iloo` (manifest already written) or `ep2_joint_iloo`, or stop here and fold this finding into the paper only after your draft review?",
};

// Written by a real boss about real questions.
it.each([
  [
    'For 0b47f04e: log full baseline outputs for the other 47 languages so future fork builds can answer "anything changed?" across the fleet (~40 h sequential background on this busy host; ~7–8 h for just the 9 other Cohere languages)?',
    0,
  ],
  [
    "For 9583b237: also run 2-seed Spot CPT for `ep1_sgd_joint_iloo` (manifest ready) and `ep2_joint_iloo` (~$8), or hold here and fold these findings into the paper only after your draft review?",
    1,
  ],
])("finds the question that a boss reworded: %s", (title, index) => {
  expect(findQuestionMeant({ title }, session(LANGUAGES, TRAINING))).toEqual({
    messageId: "m",
    index,
  });
});

it("finds none where two are alike, none is, or it was asked later", () => {
  const title = "Merge the carts?";
  expect(findQuestionMeant({ title }, session({ title }, { title }))).toBe(
    undefined,
  );
  expect(findQuestionMeant({ title }, session(TRAINING))).toBeUndefined();
  expect(findQuestionMeant({ title }, undefined)).toBeUndefined();
  const askedAtMs = Date.parse("2026-12-31T10:00:00Z");
  const later = session({ title, askedAt: "2026-12-31T11:00:00Z" });
  expect(findQuestionMeant({ title, askedAtMs }, later)).toBeUndefined();
});
