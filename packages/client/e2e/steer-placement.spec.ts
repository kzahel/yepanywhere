import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { UI_KEYS } from "../src/lib/storageKeys.js";
import { e2ePaths, expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

const sessionId = "5e7e1ace-0000-4000-8000-000000000001";
const cwd = join(e2ePaths.tempDir, "mockproject");
const SEEN = "Writing the rest of the change and its tests now.";
const STEERS = [
  "hm. someone killed my ssh connection",
  "was that you",
  "my terminal over ssh was interrupted and I was dumped to my local shell. what caused this",
];
const ANSWER = "I ran nothing that signals processes. Checking the logs.";

/** The rows Claude Code writes when messages arrive during a long command. */
function writeTranscript(): void {
  const base = Date.now() - 600_000;
  const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
  let parentUuid: string | null = null;
  const row = (uuid: string, seconds: number, rest: object) => {
    const entry = {
      parentUuid,
      uuid,
      sessionId,
      cwd,
      timestamp: at(seconds),
      ...rest,
    };
    parentUuid = uuid;
    return entry;
  };
  const says = (uuid: string, seconds: number, content: object[]) =>
    row(uuid, seconds, {
      type: "assistant",
      message: { id: `m-${uuid}`, role: "assistant", content },
    });
  const queue = (
    operation: string,
    seconds: number,
    text: string,
    i: number,
  ) => ({
    type: "queue-operation",
    operation,
    timestamp: at(seconds),
    sessionId,
    content: text,
    ...(operation === "remove"
      ? { reason: "absorbed_mid_turn", commandUuid: `steer-${i}` }
      : {}),
  });
  const entries = [
    row("ask", 0, {
      type: "user",
      message: { role: "user", content: "Fix the startup notice" },
    }),
    says("seen", 5, [{ type: "text", text: SEEN }]),
    says("run", 6, [
      {
        type: "tool_use",
        id: "typecheck",
        name: "Bash",
        input: { command: "pnpm typecheck", description: "Check types" },
      },
    ]),
    queue("enqueue", 10, STEERS[0]!, 0),
    queue("enqueue", 14, STEERS[1]!, 1),
    queue("enqueue", 132, STEERS[2]!, 2),
    row("ran", 164, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "typecheck", content: "ok" },
        ],
      },
    }),
    ...STEERS.map((text, i) => queue("remove", 165, text, i)),
    says("answer", 167, [{ type: "text", text: ANSWER }]),
  ];
  const dir = join(
    e2ePaths.claudeSessionsDir,
    hostname(),
    cwd.replace(/[/\\]/g, "-"),
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sessionId}.jsonl`),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
}

test("shows steers above the reply that answers them", async ({
  page,
  baseURL,
}) => {
  writeTranscript();
  const projectId = Buffer.from(cwd).toString("base64url");
  const url = `${baseURL}/projects/${projectId}/sessions/${sessionId}`;
  await page.setViewportSize({ width: 1200, height: 600 });
  await page.goto(url);
  const bubbles = page.locator("[data-message-user-prompt]");
  await expect(bubbles).toHaveCount(4);
  const timing = page.locator("[data-steer-timing]");
  await expect(timing).toHaveText(["+2m35s", "+2m31s", "+33s"]);
  // Rows have no box while the transcript is still settling into place.
  const boxOf = async (locator: Locator) => {
    let box: Awaited<ReturnType<Locator["boundingBox"]>> = null;
    await expect
      .poll(async () => (box = await locator.boundingBox()))
      .not.toBeNull();
    return box!;
  };
  const top = async (text: string) =>
    (await boxOf(page.getByText(text).first())).y;
  const tops = await Promise.all([SEEN, ...STEERS, ANSWER].map(top));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  // The command ran before the steers landed, so its summary is above them.
  expect(await top("1 activity hidden")).toBeLessThan(tops[1]!);

  // The timing pills share the age pill's right edge.
  const right = async (selector: string) => {
    const box = await boxOf(page.locator(selector).last());
    return box.x + box.width;
  };
  const expectAligned = async () =>
    expect(
      Math.abs(
        (await right("[data-steer-timing]")) -
          (await right("[data-is-message-age-visible] [data-message-age]")),
      ),
    ).toBeLessThan(1);
  await expectAligned();
  await recordUiCapture(page, "steer-placement-desktop");
  await timing.first().click();
  await expect(page.locator("blockquote", { hasText: SEEN })).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await expect(timing).toHaveCount(3);
  await expectAligned();
  await recordUiCapture(page, "steer-placement-phone");

  await page.evaluate(
    (key) => localStorage.setItem(key, "false"),
    UI_KEYS.steersWhereReceived,
  );
  await page.reload();
  await expect(bubbles).toHaveCount(4);
  await expect(timing).toHaveCount(0);
});
