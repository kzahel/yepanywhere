import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { InstallService } from "../../../server/src/services/InstallService.js";
import { toUrlProjectId } from "../../../shared/src/index.js";
import {
  startYaServerProcess,
  type YaServerProcess,
} from "./ya-server-process.js";

/**
 * A model endpoint that keeps what it was sent and answers every request with
 * the REPLY[…] or QUESTION[title|option] its last user message asks for, or a word.
 * A question can have prose before it: QUESTION[title|option|prose]. PASS[…]
 * passes on another session's question, by those attributes.
 */
export async function startBossModel() {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!req.url?.includes("/messages") || req.url.includes("count_tokens")) {
      res.setHeader("Content-Type", "application/json");
      res.end(req.url?.includes("count_tokens") ? '{"input_tokens":9}' : "{}");
      return;
    }
    requests.push(body);
    // A session's first request ends with a system message.
    const messages: { role: string }[] = JSON.parse(body).messages ?? [];
    const asked = JSON.stringify(
      messages.filter(({ role }) => role === "user").at(-1) ?? "",
    );
    // The last, since a note about a session can quote its own request.
    const question = [
      ...asked.matchAll(/QUESTION\[([^\]|]*)\|([^\]|]*)(?:\|([^\]|]*))?\]/g),
    ].at(-1);
    const passed = /PASS\[(.*?)\]/.exec(asked)?.[1];
    const reply = passed
      ? `Both carts hold live orders, so I would merge.\n\n[YA-ASK mode=async ${passed}]\n[/YA-ASK]`
      : question
        ? `${question[3] ? `${question[3]}\n\n` : ""}[YA-ASK mode=async]\nQ: ${question[1]}\nOptions: ${question[2]} | Neither\n[/YA-ASK]`
        : (/REPLY\[(.*?)\]/.exec(asked)?.[1] ?? "On it.");
    res.setHeader("Content-Type", "text/event-stream");
    const event = (type: string, fields: Record<string, unknown>) =>
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
      );
    event("message_start", {
      message: {
        id: `msg_${randomUUID()}`,
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-sonnet-4-6",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    });
    event("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    });
    event("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: reply },
    });
    event("content_block_stop", { index: 0 });
    event("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    });
    event("message_stop", {});
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No model port");
  return {
    requests,
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** A server whose one project, `webshop`, talks to `model`. */
export async function startBossServer(
  model: Awaited<ReturnType<typeof startBossModel>>,
) {
  let projectPath = "";
  const server: YaServerProcess = await startYaServerProcess({
    label: "project boss",
    standalone: {},
    serveBuiltClient: true,
    env: {
      USE_MOCK_SDK: "false",
      ENABLED_PROVIDERS: "claude",
      ANTHROPIC_API_KEY: "owned-fixture-only",
      ANTHROPIC_BASE_URL: model.url,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    },
    async setupProfile({ profileDir, dataDir }) {
      await mkdir(join(profileDir, "webshop"));
      projectPath = await realpath(join(profileDir, "webshop"));
      const install = new InstallService({ dataDir });
      await install.initialize();
      await install.recordSuccessfulProviders(["claude"]);
      await writeFile(
        join(dataDir, "onboarding.json"),
        JSON.stringify({ complete: true }),
      );
    },
  });
  const origin = server.baseUrl;
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Yep-Anywhere": "true",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.ok, await response.clone().text()).toBe(true);
    return response.json();
  };
  return {
    server,
    origin,
    projectPath,
    projectId: toUrlProjectId(projectPath),
    request,
  };
}
