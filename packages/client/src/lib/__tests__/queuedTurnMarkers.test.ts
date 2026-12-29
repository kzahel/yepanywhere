// @vitest-environment node
import {
  PROJECT_BOSS_NEWS_TEXT,
  wrapProjectBossNote,
} from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import { bossCompletion, parseUserPrompt } from "../parseUserPrompt";
import { stripQueuedTurnMarkers } from "../queuedTurnMarkers";

it("summarizes one worker completion without hiding other news", () => {
  const task =
    "- Parser (v2) (session a, claude, idle): Task complete just now — Passed";
  const parser = { title: "Parser (v2)", sessionId: "a", step: false };
  expect(bossCompletion(task)).toEqual(parser);
  // A worker may quote another's completion.
  expect(
    bossCompletion(`${task}; - UI (session b): Task complete 2m — Done`),
  ).toEqual(parser);
  expect(
    bossCompletion(task.replace("Task complete", "done (step)"))?.step,
  ).toBe(true);
  expect(
    bossCompletion(task + "\n- UI (session b): needs approval"),
  ).toBeUndefined();
  expect(bossCompletion(task + "\n  async ask: Proceed?")).toBeUndefined();
});

describe("stripQueuedTurnMarkers", () => {
  it("strips a legacy leading time marker", () => {
    expect(stripQueuedTurnMarkers("(343s ago)\n\nreal message")).toBe(
      "real message",
    );
    expect(stripQueuedTurnMarkers("--- (13s later)\n\nreal message")).toBe(
      "real message",
    );
  });

  it("strips a needle-bearing anchor", () => {
    expect(
      stripQueuedTurnMarkers(
        '(525s ago, had seen: "…tail of the streamed text")\n\nreal message',
      ),
    ).toBe("real message");
  });

  it("strips leading and trailing turn timestamps", () => {
    expect(
      stripQueuedTurnMarkers("[sent 2026-08-06T06:40:12.123Z]\n\nmessage"),
    ).toBe("message");
    expect(
      stripQueuedTurnMarkers("message\n\n[sent 2026-08-06T06:40:12.123Z]"),
    ).toBe("message");
  });

  it("strips an anchor plus a before-placement timestamp together", () => {
    expect(
      stripQueuedTurnMarkers(
        "(45s ago)\n\n[sent 2026-08-06T06:40:12.123Z]\n\nmessage",
      ),
    ).toBe("message");
  });

  it("strips the needle-only anchor form used alongside turn stamps", () => {
    expect(
      stripQueuedTurnMarkers(
        '(had seen: "tail text")\n\n[sent 2026-08-06T06:40:12.123Z]\n\nmessage',
      ),
    ).toBe("message");
  });

  it("leaves plain text alone", () => {
    expect(stripQueuedTurnMarkers("just a (normal) message")).toBe(
      "just a (normal) message",
    );
  });
});

describe("parseUserPrompt marker hiding", () => {
  it("hides queued-turn markers from display text", () => {
    expect(
      parseUserPrompt('(45s ago, had seen: "context tail")\n\nhello').text,
    ).toBe("hello");
    expect(
      parseUserPrompt("hello\n\n[sent 2026-08-06T06:40:12.123Z]").text,
    ).toBe("hello");
  });
});

it("shows Yep Anywhere's own news to a boss as the note alone", () => {
  const shown = (text: string) => {
    const { text: typed, bossNote } = parseUserPrompt(
      wrapProjectBossNote("Fix login: its turn ended", text),
    );
    return [typed, bossNote];
  };
  expect(shown(PROJECT_BOSS_NEWS_TEXT)).toEqual([
    "",
    "Fix login: its turn ended",
  ]);
  expect(shown("What is new?")).toEqual([
    "What is new?",
    "Fix login: its turn ended",
  ]);
  expect(parseUserPrompt(PROJECT_BOSS_NEWS_TEXT).text).toBe(
    PROJECT_BOSS_NEWS_TEXT,
  );
});
