import { expect, it } from "vitest";
import {
  type ContentSearchFilter,
  matchContentSearchBatch,
} from "../../src/routes/session-content-search-matches.js";
import type { VisibleMessageText } from "../../src/sessions/message-text.js";

const filter: ContentSearchFilter = {
  query: "Red  Fox",
  roles: ["user", "assistant"],
};
const at = (minute: number) => new Date(minute * 60_000).toISOString();
const message = (
  id: string,
  fields: Partial<VisibleMessageText> = {},
): VisibleMessageText => ({
  id,
  role: "user",
  text: "a red\nfox",
  timestamp: at(5),
  ...fields,
});
const found = (
  messages: VisibleMessageText[],
  overrides: Partial<ContentSearchFilter> = {},
) =>
  matchContentSearchBatch(
    messages,
    { ...filter, ...overrides },
    10,
  ).matches.map(({ id, ordinal }) => [id, ordinal]);

it("numbers matches by every message read, matching or not", () => {
  const { matches, ordinal } = matchContentSearchBatch(
    [
      message("a", { text: "blue" }),
      message("b"),
      message("c", { role: undefined }),
      message("d", { role: "assistant" }),
    ],
    filter,
    10,
  );
  expect(matches.map((match) => [match.id, match.ordinal])).toEqual([
    ["b", 12],
    ["d", 14],
  ]);
  expect(ordinal).toBe(14);
});

it("includes both range ends and leaves untimed messages out of a range", () => {
  const messages = [
    message("early", { timestamp: at(1) }),
    message("start", { timestamp: at(2) }),
    message("end", { timestamp: at(4) }),
    message("late", { timestamp: at(6) }),
    message("untimed", { timestamp: undefined }),
  ];
  const [after, before] = [2 * 60_000, 4 * 60_000];
  expect(found(messages, { after, before })).toEqual([
    ["start", 12],
    ["end", 13],
  ]);
  expect(found(messages, { after }).map(([id]) => id)).toEqual([
    "start",
    "end",
    "late",
  ]);
  expect(found(messages)).toHaveLength(5);
});

it("lets the latest matching copy of a resent turn replace the earlier one", () => {
  expect(
    found([
      message("turn"),
      message("other"),
      message("turn", { resent: true }),
    ]),
  ).toEqual([
    ["other", 12],
    ["turn", 13],
  ]);
  expect(
    found([message("turn"), message("turn", { resent: true, text: "blue" })]),
  ).toEqual([["turn", 11]]);
});
