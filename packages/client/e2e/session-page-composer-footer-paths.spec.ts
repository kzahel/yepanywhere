import { expect, test } from "./fixtures.js";
import {
  json,
  liveUpdate,
  streamResponses,
  openSessionPage,
  sessionId,
  typeEachKeyWithin100ms,
} from "./support/session-page-harness.js";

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
