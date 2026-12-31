import type { AskContext } from "@yep-anywhere/shared";
import { parseAskPointer } from "@yep-anywhere/shared/transcript/askPointers";
import { proseWithoutYaAsks } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { type Context, Hono } from "hono";
import { renderMarkdownToHtml } from "../augments/markdown-augments.js";
import { SUPERUSER } from "../auth/principal.js";
import type { ApiConversation } from "../core-api/conversation.js";
import { CoreApiError } from "../core-api/errors.js";
import type { CoreApi } from "../core-api/service.js";
import {
  ProjectBossError,
  type ProjectBossService,
} from "../services/ProjectBossService.js";

/** The answers a boss is told of are quoted to it in 300 characters at most. */
const MAX_ANSWER = 1000;

/** The messages around a question, with the asking one's prose rendered. */
async function askContext(
  sessionId: string,
  { messages, coverage }: ApiConversation,
): Promise<AskContext> {
  return {
    sessionId,
    messages: await Promise.all(
      messages.map(
        async ({ id, role, createdAt, truncated, content, questions }) => {
          const text = content
            .map((part) => (part.kind === "text" ? part.text : ""))
            .join("\n");
          const message = { id, role, createdAt, truncated, text };
          return id === coverage.aroundMessageId
            ? {
                ...message,
                matched: true as const,
                html: await renderMarkdownToHtml(proseWithoutYaAsks(text)),
                questions: questions ?? [],
              }
            : message;
        },
      ),
    ),
  };
}

/**
 * What the user reads and answers of a worker's question on its boss's page.
 * Superuser routes, as those in project-boss.ts. Contract:
 * topics/project-boss.md.
 */
export function createProjectBossAnswerRoutes(
  bosses: Pick<ProjectBossService, "noteDirectAnswer">,
  core: () => Pick<CoreApi, "read">,
): Hono {
  const routes = new Hono();
  const refused = (c: Context, error: unknown) => {
    // For example, sessions are still being read after a server start.
    if (error instanceof ProjectBossError || error instanceof CoreApiError)
      return c.json({ error: error.message }, error.status);
    throw error;
  };

  routes.get("/sessions/:sessionId/ask-context", async (c) => {
    const sessionId = c.req.param("sessionId");
    const { around, before, after } = c.req.query();
    try {
      const view = await core().read("conversation", SUPERUSER, {
        sessionId,
        query: {
          around: around ?? "latest",
          ...(before === undefined ? {} : { before }),
          ...(after === undefined ? {} : { after }),
        },
        signal: c.req.raw.signal,
      });
      return c.json(await askContext(sessionId, view as ApiConversation));
    } catch (error) {
      return refused(c, error);
    }
  });

  // The answer itself went to the session. This only tells its boss.
  routes.post("/sessions/:sessionId/project-boss/answers", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      pointer?: unknown;
      answer?: unknown;
    } | null;
    if (
      typeof body?.pointer !== "string" ||
      body.pointer.length > 600 ||
      !parseAskPointer(body.pointer) ||
      typeof body.answer !== "string" ||
      !body.answer.trim()
    )
      return c.json({ error: "Expected {pointer,answer}" }, 400);
    try {
      const recorded = await bosses.noteDirectAnswer({
        sessionId: c.req.param("sessionId"),
        pointer: body.pointer,
        answer: body.answer.slice(0, MAX_ANSWER),
      });
      return c.json({ recorded });
    } catch (error) {
      return refused(c, error);
    }
  });

  return routes;
}
