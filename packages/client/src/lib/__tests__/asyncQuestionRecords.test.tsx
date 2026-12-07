import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const subscribeDraftStorage = vi.fn((_key: string, _listener: () => void) =>
  vi.fn(),
);
vi.mock("../draftSyncStorage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../draftSyncStorage")>()),
  subscribeDraftStorage,
}));

const {
  getQuestionRecords,
  questionStorageKey,
  updateQuestionRecord,
  useQuestionRecords,
} = await import("../asyncQuestionRecords");

afterEach(() => {
  subscribeDraftStorage.mockClear();
  localStorage.clear();
});

function Records({ id, tick }: { id: string; tick: number }) {
  useQuestionRecords(id);
  return <span>{tick}</span>;
}

it("keeps one draft subscription across re-renders of the same session", () => {
  // Each wildcard subscription refreshes the whole synced draft index, so a
  // session page that re-renders on every transcript append must not
  // resubscribe.
  const view = render(<Records id="yep-async-questions:local:a" tick={0} />);
  for (let tick = 1; tick <= 5; tick++)
    view.rerender(<Records id="yep-async-questions:local:a" tick={tick} />);
  expect(subscribeDraftStorage).toHaveBeenCalledTimes(1);
  view.rerender(<Records id="yep-async-questions:local:b" tick={6} />);
  expect(subscribeDraftStorage).toHaveBeenCalledTimes(2);
  expect(subscribeDraftStorage.mock.calls.map(([key]) => key)).toEqual([
    "yep-async-questions:local:a:*",
    "yep-async-questions:local:b:*",
  ]);
  view.unmount();
});

it("reads and dismisses a background host's question under its persisted account", () => {
  // After a reload a merged-Inbox host other than the current one has a
  // persisted draft owner but has not registered it in this tab yet.
  const source = "host:host-beta";
  const key = questionStorageKey(source, "s1");
  const id = JSON.stringify(["m1", 0]);
  const scoped = `draft-account:bob:${key}:${id}`;
  localStorage.setItem(`draft-owner:${encodeURIComponent(source)}`, "bob");
  localStorage.setItem(
    scoped,
    JSON.stringify({
      draft: "half an answer",
      dismissed: false,
      seen: true,
      answer: null,
      edits: 1,
    }),
  );

  expect(getQuestionRecords(key)[id]?.draft).toBe("half an answer");

  updateQuestionRecord(key, id, { dismissed: true });
  expect(JSON.parse(localStorage.getItem(scoped) ?? "null")).toMatchObject({
    draft: "half an answer",
    dismissed: true,
  });
  expect(localStorage.getItem(`${key}:${id}`)).toBeNull();
});

it("reads and dismisses a background host's question saved for the default superuser", () => {
  // The default superuser's persisted owner is "", whose records are unscoped.
  const source = "host:host-gamma";
  const key = questionStorageKey(source, "s1");
  const id = JSON.stringify(["m1", 0]);
  localStorage.setItem(`draft-owner:${encodeURIComponent(source)}`, "");
  localStorage.setItem(
    `${key}:${id}`,
    JSON.stringify({
      draft: "owner draft",
      dismissed: false,
      seen: true,
      answer: null,
      edits: 1,
    }),
  );

  expect(getQuestionRecords(key)[id]?.draft).toBe("owner draft");

  updateQuestionRecord(key, id, { dismissed: true });
  expect(
    JSON.parse(localStorage.getItem(`${key}:${id}`) ?? "null"),
  ).toMatchObject({ draft: "owner draft", dismissed: true });
  const stored = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  );
  expect(stored.filter((name) => name?.includes(key))).toEqual([
    `${key}:${id}`,
  ]);
});
