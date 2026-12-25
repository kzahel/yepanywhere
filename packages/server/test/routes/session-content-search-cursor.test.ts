import { afterEach, expect, it, vi } from "vitest";
import { ContentSearchCursors } from "../../src/routes/session-content-search-cursor.js";

const position = {
  reader: "byte:42",
  ordinal: 7,
  sourceVersion: "v1",
  tail: false,
};

afterEach(() => {
  vi.useRealTimers();
});

it("opens a cursor only for its own query, process and lifetime", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  const cursors = new ContentSearchCursors();
  const cursor = cursors.seal("query-a", position);
  expect(cursors.open("query-a", cursor)).toEqual(position);
  expect(cursors.open("query-b", cursor)).toBeNull();
  expect(new ContentSearchCursors().open("query-a", cursor)).toBeNull();

  vi.setSystemTime(30 * 60_000);
  expect(cursors.open("query-a", cursor)).toEqual(position);
  vi.setSystemTime(30 * 60_000 + 1);
  expect(cursors.open("query-a", cursor)).toBeNull();
});

it("rejects altered and malformed cursors instead of throwing", () => {
  const cursors = new ContentSearchCursors();
  const bytes = Buffer.from(cursors.seal("query", position), "base64url");
  bytes[bytes.length - 1]! ^= 1;
  expect(cursors.open("query", bytes.toString("base64url"))).toBeNull();
  for (const malformed of ["short", "%%%", "A".repeat(200)]) {
    expect(cursors.open("query", malformed)).toBeNull();
  }
});
