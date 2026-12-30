import { expect, test } from "./fixtures.js";
import {
  json,
  liveUpdate,
  streamResponses,
  openSessionPage,
  sessionId,
  typeEachKeyWithin100ms,
  userTurn,
} from "./support/session-page-harness.js";
import { recordUiCapture } from "./support/ui-capture.js";

/**
 * Typing into the session page's composer footer while the transcript
 * streams: the approval panel's denial reason and the question panel's Other
 * answer. Each case also checks the response the typed text is sent in.
 */

test.use({ serviceWorkers: "block", viewport: { width: 1600, height: 900 } });

const inputPath = `/sessions/${sessionId}/input`;
const accepted = (route: Parameters<typeof json>[0]) =>
  json(route, 200, { accepted: true, pendingInputRequest: null });

const approvalRequest = {
  id: "pin-approval",
  sessionId,
  type: "tool-approval",
  prompt: "Run the tests",
  toolName: "Bash",
  toolInput: { command: "pnpm test", description: "Run the tests" },
  timestamp: "2026-01-02T10:05:00.000Z",
};

const questionRequest = {
  id: "pin-question",
  sessionId,
  type: "question",
  prompt: "Which parser?",
  toolName: "AskUserQuestion",
  toolInput: {
    questions: [
      {
        question: "Which parser should I use?",
        header: "Parser",
        multiSelect: false,
        options: [
          { label: "Recursive descent", description: "Hand written" },
          { label: "Generated", description: "From a grammar" },
        ],
      },
    ],
  },
  timestamp: "2026-01-02T10:05:00.000Z",
};

async function openWithRequest(
  page: Parameters<typeof openSessionPage>[0],
  baseURL: string,
  request: Record<string, unknown>,
  messages?: unknown[],
) {
  // A waiting session also asks for its pending request directly.
  await page.route(`**/api/sessions/${sessionId}/pending-input`, (route) =>
    json(route, 200, { request }),
  );
  return openSessionPage(page, baseURL, {
    owner: "self",
    processState: "waiting-input",
    pendingInputRequest: request,
    composerHidden: true,
    messages,
  });
}

test("a typed reason denies an approval with feedback, each key shown within 100 ms", async ({
  page,
  baseURL,
}) => {
  await streamResponses(page);
  const session = await openWithRequest(page, baseURL, approvalRequest);
  await session.answer("POST", inputPath, accepted);
  const footer = page.locator("[data-session-input-inner]");
  await footer
    .getByRole("button", { name: "Tell the agent what to do instead" })
    .click();
  const reason = footer.getByPlaceholder(
    "Tell the agent what to do instead...",
  );
  await typeEachKeyWithin100ms(reason, "use vitest", (typed) =>
    session.emit("message", liveUpdate(typed.length)),
  );
  await expect(
    page
      .locator("[data-message-list]")
      .getByText("Live update 9.", { exact: true }),
  ).toBeVisible();
  await footer.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(session.requests).toEqual([`POST ${inputPath}`]);
  expect(session.calls[0]?.body).toMatchObject({
    requestId: "pin-approval",
    response: "deny",
    feedback: "use vitest",
  });
});

test("a typed Other answer is sent, each key shown within 100 ms", async ({
  page,
  baseURL,
}) => {
  await streamResponses(page);
  const session = await openWithRequest(page, baseURL, questionRequest);
  await session.answer("POST", inputPath, accepted);
  const footer = page.locator("[data-session-input-inner]");
  await footer.getByRole("button", { name: /Other/ }).click();
  const other = footer.getByPlaceholder("Type your answer...");
  await typeEachKeyWithin100ms(other, "pratt parser", (typed) =>
    session.emit("message", liveUpdate(typed.length)),
  );
  await expect(
    page
      .locator("[data-message-list]")
      .getByText("Live update 11.", { exact: true }),
  ).toBeVisible();
  await footer.getByRole("button", { name: /^Submit/ }).click();
  await expect.poll(session.requests).toEqual([`POST ${inputPath}`]);
  expect(session.calls[0]?.body).toMatchObject({
    requestId: "pin-question",
    response: "approve",
    answers: { "Which parser should I use?": "pratt parser" },
  });
});

test("issue links in question options open without choosing the option", async ({
  page,
  context,
  baseURL,
}) => {
  const trackerUrl = "https://tracker.test/browse/AIP-2948";
  await context.route("https://tracker.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Issue</title>" }),
  );
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        settings: {
          ...body.settings,
          issueAssociations: { enabled: true, scope: "viewed", recentDays: 7 },
        },
      },
    });
  });
  await page.route("**/api/issues?*", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "aip",
            key: "AIP-2948",
            url: trackerUrl,
            title: null,
            provider: "jira",
            kind: "issue",
            sessionCount: 1,
            unresolved: false,
          },
        ],
        nextOffset: null,
        supportedSorts: ["mentioned"],
        coverage: { active: false, error: null, counts: [], settings: {} },
      },
    }),
  );
  await openWithRequest(
    page,
    baseURL,
    {
      ...questionRequest,
      toolInput: {
        questions: [
          {
            question: "Is AIP-2948 ready to close?",
            header: "Close",
            multiSelect: false,
            options: [
              {
                label: "Close AIP-2948 now",
                description: "The fix for AIP-2948 is merged",
              },
              { label: "Leave it open", description: "Wait for the release" },
            ],
          },
        ],
      },
    },
    [
      userTurn("turn-1", "First request about the parser", 0),
      {
        type: "assistant",
        uuid: "ask-1",
        parentUuid: "turn-1",
        timestamp: "2026-01-02T10:01:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "[YA-ASK mode=async]\nQ: Start on AIP-2948?\nOptions: Yes, start AIP-2948 | Not yet\n[/YA-ASK]",
            },
          ],
        },
      },
    ],
  );
  const footer = page.locator("[data-session-input-inner]");
  const card = page.locator("[data-async-question-reply]");
  const chosen = footer.getByRole("button", { name: "Close AIP-2948 now" });
  const sent: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/(?:messages|input)$/.test(request.url())
    )
      sent.push(request.url());
  });
  for (const viewport of [
    { width: 1000, height: 600 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize(viewport);
    await expect
      .poll(async () => {
        const box = await footer.boundingBox();
        return box && box.x >= 0 && box.x + box.width <= viewport.width;
      })
      .toBe(true);
    await expect(footer.getByRole("link")).toHaveCount(3);
    await expect(card.getByRole("link")).toHaveCount(2);
    await recordUiCapture(page, `question-links-${viewport.width}`, viewport);
    for (const link of [
      footer.getByRole("link").nth(1),
      footer.getByRole("link").nth(2),
      card.getByRole("link").nth(1),
    ]) {
      const opened = page.waitForEvent("popup");
      await link.click();
      const popup = await opened;
      await popup.waitForURL(trackerUrl);
      await popup.close();
    }
  }
  await expect(chosen).toHaveAttribute("aria-pressed", "false");
  expect(sent).toEqual([]);

  // The keyboard reaches an option and then the links in it.
  await chosen.focus();
  await page.keyboard.press("Tab");
  await expect(footer.getByRole("link").nth(1)).toBeFocused();
  const opened = page.waitForEvent("popup");
  await page.keyboard.press("Enter");
  await (await opened).close();
  await expect(chosen).toHaveAttribute("aria-pressed", "false");

  // Anywhere else on the card chooses the option. Its button covers the text,
  // so the click goes to that point rather than to the text's own element.
  await footer.getByText("is merged").click({ force: true });
  await expect(chosen).toHaveAttribute("aria-pressed", "true");
});
