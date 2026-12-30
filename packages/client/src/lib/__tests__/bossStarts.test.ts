// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ABANDONED_START_MS,
  type BossStartDeps,
  holdBossStart,
  resumeBossStarts,
  sendBossStart,
  unconfirmedBossStart,
} from "../bossStarts";
import { LOCAL_CLIENT_SUMMARY_SOURCE_KEY } from "../clientSummaryStore";
import {
  createSessionDraftStorageKey,
  saveSessionDraft,
} from "../sessionDraftStorage";

const draft = {
  sourceKey: LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  sessionId: "boss",
};
const request = {
  projectId: "p",
  message: "Do it",
  options: {},
  metadata: undefined,
};
const fetch = vi.fn();
const deps: BossStartDeps = {
  creationKey: "ya-session-creation:local:me:boss",
  draft,
  projectId: "p",
  transport: { fetch } as unknown as BossStartDeps["transport"],
  t: ((key: string) => key) as BossStartDeps["t"],
  showToast: vi.fn(),
  navigate: vi.fn(),
  basePath: "",
  showFiles: vi.fn(),
};
const hold = (text = "Do it") =>
  holdBossStart(deps, { text, label: "Haiku", files: [], uploads: [] });
const drafted = () =>
  JSON.parse(localStorage.getItem(createSessionDraftStorageKey(draft)) ?? "{}")
    .text;
const records = () =>
  Array.from(
    { length: localStorage.length },
    (_, i) => localStorage.key(i)!,
  ).filter((key) => key.includes(":boss:"));
const sent = () =>
  fetch.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([, init]) => JSON.parse(init.body).requestId);

beforeEach(() => {
  fetch.mockReset();
});
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("returns another tab's start once, after that tab has had its time", async () => {
  vi.useFakeTimers();
  const start = hold();
  // Seen from a tab that did not press it.
  const [key] = records();
  const saved = JSON.parse(localStorage.getItem(key!)!);
  const copy = `${key}-elsewhere`;
  localStorage.removeItem(key!);
  localStorage.setItem(
    copy,
    JSON.stringify({ ...saved, bossStart: { ...saved.bossStart, tab: "x" } }),
  );
  expect(resumeBossStarts(deps)).toBe(ABANDONED_START_MS);
  expect(drafted()).toBeUndefined();
  vi.advanceTimersByTime(ABANDONED_START_MS);
  saveSessionDraft(draft, "Next");
  expect(resumeBossStarts(deps)).toBeNull();
  expect(drafted()).toBe("Do it\n\nNext");

  // The tab that pressed it finds its record gone, and neither sends the
  // prompt nor returns it a second time.
  await sendBossStart(deps, start, request);
  start.giveBack();
  expect(sent()).toEqual([]);
  expect(drafted()).toBe("Do it\n\nNext");
});

it("retries the same prompt after an unanswered start, and starts another afresh", async () => {
  fetch.mockRejectedValue(new Error("offline"));
  await sendBossStart(deps, hold(), request);
  expect(drafted()).toBe("Do it");
  expect(unconfirmedBossStart(deps.creationKey)).not.toBeNull();

  await sendBossStart(deps, hold("Else"), { ...request, message: "Else" });
  expect(records()).toHaveLength(2);

  fetch.mockResolvedValue({ projectId: "p", sessionId: "new" });
  await sendBossStart(deps, hold(), request);
  const [first, other, again] = sent();
  expect(again).toBe(first);
  expect(other).not.toBe(first);
  expect(records()).toHaveLength(1);
});

it("keeps a file that finishes uploading before the start is sent", async () => {
  const at = "2026-12-30T00:00:00.000Z";
  const file = {
    id: "f",
    batchId: "b",
    originalName: "f.txt",
    name: "f.txt",
    size: 1,
    mimeType: "text/plain",
    createdAt: at,
    updatedAt: at,
  };
  const start = holdBossStart(deps, {
    text: "Do it",
    label: "Haiku",
    files: [],
    uploads: [Promise.resolve(file)],
  });
  await Promise.all(start.uploads);
  // What a reload would find.
  const saved = JSON.parse(localStorage.getItem(records()[0]!)!);
  expect(JSON.parse(saved.draftAttachments)).toEqual([file]);

  fetch.mockResolvedValue({ projectId: "p", sessionId: "new" });
  await sendBossStart(deps, start, request);
  const post = fetch.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(JSON.parse(post[1].body).stagedAttachments).toEqual([file]);
});
