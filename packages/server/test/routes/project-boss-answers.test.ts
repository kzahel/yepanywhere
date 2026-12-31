import { expect, it, vi } from "vitest";
import { CoreApiError } from "../../src/core-api/errors.js";
import { createProjectBossAnswerRoutes } from "../../src/routes/project-boss-answers.js";

function routes(read = vi.fn()) {
  const noteDirectAnswer = vi.fn(async () => true);
  const app = createProjectBossAnswerRoutes({ noteDirectAnswer }, () => ({
    read,
  }));
  return { app, noteDirectAnswer };
}

it("renders the asking message's prose without its question blocks", async () => {
  const text = "Two **paths**.\n\n[YA-ASK mode=async]\nQ: Split it?\n[/YA-ASK]";
  const message = {
    role: "agent",
    createdAt: null,
    truncated: false,
    content: [{ kind: "text", format: "markdown", text }],
  };
  const questions = [
    { index: 0, title: "Split it?", options: [], mode: "async" },
  ];
  const read = vi.fn(async () => ({
    messages: [
      { ...message, id: "m0" },
      { ...message, id: "m1", questions },
    ],
    coverage: { aroundMessageId: "m1" },
  }));
  const { app } = routes(read);
  const context = await (
    await app.request("/sessions/s/ask-context?around=m1&before=1")
  ).json();
  expect(read.mock.calls[0]).toMatchObject([
    "conversation",
    { kind: "superuser" },
    { sessionId: "s", query: { around: "m1", before: "1" } },
  ]);
  expect(context.messages[0]).not.toHaveProperty("html");
  expect(context.messages[1]).toMatchObject({ matched: true, questions });
  expect(context.messages[1].html).toContain("<strong>paths</strong>");
  expect(context.messages[1].html).not.toContain("Split it?");
});

it("passes on that a message is gone", async () => {
  const { app } = routes(
    vi.fn(async () => {
      throw new CoreApiError("anchor_unavailable", "Gone", 404);
    }),
  );
  expect((await app.request("/sessions/s/ask-context?around=x")).status).toBe(
    404,
  );
});

it("records an answer only with a pointer that names a question", async () => {
  const { app, noteDirectAnswer } = routes();
  const post = (body: unknown) =>
    app.request("/sessions/w/project-boss/answers", {
      method: "POST",
      body: JSON.stringify(body),
    });
  for (const body of [
    { pointer: "ask=m", answer: "Yes" },
    { pointer: "note", answer: "Yes" },
    { pointer: "ask=m:0", answer: " " },
    null,
  ])
    expect((await post(body)).status).toBe(400);
  expect(noteDirectAnswer).not.toHaveBeenCalled();
  expect(
    await (await post({ pointer: "ask=m:0", answer: "Yes" })).json(),
  ).toEqual({ recorded: true });
  expect(noteDirectAnswer).toHaveBeenCalledWith({
    sessionId: "w",
    pointer: "ask=m:0",
    answer: "Yes",
  });
});
