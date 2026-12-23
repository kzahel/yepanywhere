import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "../../../src/sdk/providers/codex-app-server-client.js";
import {
  HELPER_SIDE_MODEL_CHEAPEST,
  legacyGatewayServiceEntry,
} from "@yep-anywhere/shared";
import { codexCli } from "../../../src/sdk/cli-installation-runtime.js";
import { CodexOSSProvider } from "../../../src/sdk/providers/codex-oss.js";
import { log } from "../../../src/sdk/providers/codex-log.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

it("preserves multibyte text split across Codex stdout and stderr chunks", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);

  const client = new CodexAppServerClient("unused-codex", ".", {});
  const observer = vi.fn();
  const debug = vi.spyOn(log, "debug").mockImplementation(() => {});
  client.setNotificationObserver(observer);
  try {
    const connected = client.connect();
    child.emit("spawn");
    await connected;

    const notification = {
      method: "item/agentMessage/delta",
      params: { delta: "a😀\u2028b" },
    };
    const bytes = Buffer.from(`${JSON.stringify(notification)}\n`);
    const split = bytes.indexOf(Buffer.from("😀")) + 1;

    stdout.write(bytes.subarray(0, split));
    expect(observer).not.toHaveBeenCalled();
    stdout.write(bytes.subarray(split));

    await vi.waitFor(() =>
      expect(observer).toHaveBeenCalledExactlyOnceWith(notification),
    );

    const errorText = Buffer.from("😀 diagnostic\n");
    stderr.write(errorText.subarray(0, 1));
    stderr.write(errorText.subarray(1));
    await vi.waitFor(() =>
      expect(debug).toHaveBeenCalledExactlyOnceWith(
        { stderr: "😀 diagnostic" },
        "codex app-server stderr",
      ),
    );
  } finally {
    stdout.destroy();
    stderr.destroy();
    debug.mockRestore();
    await client.close();
  }
});

it("forgets a request that times out, and ignores its late answer", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const client = new CodexAppServerClient("unused-codex", ".", {});
  try {
    const connecting = client.connect();
    child.emit("spawn");
    await connecting;
    await expect(client.request("thread/read", {}, 5)).rejects.toThrow(
      "Codex thread/read timed out",
    );
    expect(client).toHaveProperty("pendingRequests.size", 0);

    const next = client.request("thread/read", {}, 5_000);
    const [late, id] = String(stdin.read())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).id);
    stdout.write(`${JSON.stringify({ id: late, result: "late" })}\n`);
    stdout.write(`${JSON.stringify({ id, result: "answer" })}\n`);
    expect(await next).toBe("answer");
  } finally {
    await client.close();
  }
});

describe("credentials an endpoint repeats back", () => {
  const key = 'sk-one "quoted"';
  const escaped = JSON.stringify(key).slice(1, -1);

  async function connected(secrets: string[]) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
    const client = new CodexAppServerClient(
      "unused-codex",
      ".",
      {},
      undefined,
      undefined,
      [],
      secrets,
    );
    const debug = vi.spyOn(log, "debug").mockImplementation(() => {});
    const connecting = client.connect();
    child.emit("spawn");
    await connecting;
    return {
      client,
      stderr,
      logged: () => JSON.stringify(debug.mock.calls),
      send: (message: unknown) =>
        stdout.write(
          `${typeof message === "string" ? message : JSON.stringify(message)}\n`,
        ),
      async close() {
        for (const stream of [stdin, stdout, stderr]) stream.destroy();
        debug.mockRestore();
        await client.close();
      },
    };
  }

  it("are removed from stderr, however it is split", async () => {
    const f = await connected([key]);
    try {
      f.stderr.write(`refused Bearer ${key.slice(0, 5)}`);
      f.stderr.write(`${key.slice(5)}\nbody {"token":"${escaped}"}\nlast `);
      f.stderr.write(encodeURIComponent(key));
      f.stderr.end();
      await vi.waitFor(() => expect(f.logged()).toContain("last [REDACTED]"));
      expect(f.logged()).toContain("refused Bearer [REDACTED]");
      expect(f.logged()).not.toContain("sk-one");
    } finally {
      await f.close();
    }
  });

  it("do not survive in part when a line is too long to keep", async () => {
    const f = await connected([key]);
    try {
      f.stderr.write(`${"x".repeat(70_000)}${key.slice(0, 5)}`);
      f.stderr.write(`${key.slice(5)}\nnext line\n`);
      await vi.waitFor(() => expect(f.logged()).toContain("next line"));
      expect(f.logged()).not.toMatch(/sk-one|quoted/u);
    } finally {
      await f.close();
    }
  });

  it("are removed from turn errors and refused requests, but not from content", async () => {
    const f = await connected([key, "other"]);
    try {
      const error = {
        message: `401: ${key}`,
        additionalDetails: `{"token":"${escaped}"}`,
        codexErrorInfo: "other",
        misalignment: null,
      };
      const clean = {
        ...error,
        message: "401: [REDACTED]",
        additionalDetails: '{"token":"[REDACTED]"}',
      };
      f.send({
        method: "error",
        params: { error, willRetry: true, threadId: "other", turnId: "u" },
      });
      f.send({
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "u", items: [], error } },
      });
      const item = { type: "agentMessage", id: "i", text: key };
      f.send({ method: "item/completed", params: { item } });
      expect((await f.client.nextNotification()).params).toEqual({
        error: clean,
        willRetry: true,
        threadId: "other",
        turnId: "u",
      });
      expect((await f.client.nextNotification()).params).toEqual({
        threadId: "t",
        turn: { id: "u", items: [], error: clean },
      });
      expect((await f.client.nextNotification()).params).toEqual({ item });

      const refused = f.client.request("thread/start");
      f.send({
        id: 1,
        error: { code: -32000, message: key, data: { body: [key] } },
      });
      await expect(refused).rejects.toMatchObject({
        message: "[REDACTED]",
        jsonRpcData: { body: ["[REDACTED]"] },
      });

      f.send(`panicked at ${key}`);
      await vi.waitFor(() =>
        expect(f.logged()).toContain("panicked at [REDACTED]"),
      );
      expect(f.logged()).not.toContain("sk-one");
    } finally {
      await f.close();
    }
  });
});

it.each([
  {
    model: undefined,
    serviceId: "first",
    expectedModel: "shared-model",
    expectedEffort: "medium",
  },
  {
    model: "second::shared-model",
    serviceId: "second",
    expectedModel: "shared-model",
    expectedEffort: undefined,
  },
  {
    model: HELPER_SIDE_MODEL_CHEAPEST,
    pinnedService: "second",
    serviceId: "second",
    expectedModel: "second-mini",
    expectedEffort: undefined,
  },
])(
  "routes a Codex OSS recap to $serviceId and redacts credential diagnostics",
  async ({
    model,
    pinnedService,
    serviceId,
    expectedModel,
    expectedEffort,
  }) => {
    const key = 'sk-helper "fixture"';
    const baseUrl = (id: string) => `http://${id}.test`;
    const provider = new CodexOSSProvider();
    provider.setGatewayServices(
      ["first", "second"].map((id) => ({
        ...legacyGatewayServiceEntry(baseUrl(id)),
        id,
        apiKey: id === serviceId ? key : "other-gateway-key",
        codexEnabled: true,
        ...(id === "first"
          ? { effortLevels: ["medium" as const, "high" as const] }
          : {}),
      })),
    );
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST")
        return new Response("Unsupported parameter: reasoning_effort", {
          status: 400,
        });
      if (url.startsWith(baseUrl(serviceId)))
        expect(new Headers(init?.headers).get("authorization")).toBe(
          `Bearer ${key}`,
        );
      return Response.json({
        data: [
          { id: "shared-model", max_model_len: 48_000 },
          {
            id: url.startsWith(baseUrl("second"))
              ? "second-mini"
              : "first-mini",
            max_model_len: 48_000,
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const launch = vi.spyOn(codexCli, "launch").mockResolvedValue("codex");
    const debug = vi.spyOn(log, "debug").mockImplementation(() => {});
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    const requests: Record<string, Record<string, unknown>> = {};
    const lines = createInterface({ input: stdin });
    lines.on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (!id) return;
      requests[method] = params;
      const result =
        method === "thread/start"
          ? { thread: { id: "helper" } }
          : method === "turn/start"
            ? {
                turn: {
                  status: "failed",
                  items: [],
                  error: { message: `Rejected ${key}` },
                },
              }
            : { userAgent: "fixture" };
      if (method === "turn/start") stderr.write(`Gateway echoed ${key}\n`);
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    });
    let helperCatalog: unknown;
    vi.mocked(spawn).mockImplementationOnce((_command, args) => {
      const catalogFlag = (args as string[]).find((arg) =>
        arg.startsWith("model_catalog_json="),
      );
      if (catalogFlag)
        helperCatalog = JSON.parse(
          readFileSync(
            JSON.parse(catalogFlag.slice("model_catalog_json=".length)),
            "utf8",
          ),
        );
      queueMicrotask(() => child.emit("spawn"));
      return child as unknown as ChildProcess;
    });
    try {
      await expect(
        provider.generateSummary({
          purpose: "recap",
          strategy: "side-session",
          recentAssistantText: ["Worked on a fixture"],
          model,
          ...(pinnedService
            ? { gatewayRoute: { serviceId: pinnedService } }
            : {}),
        }),
      ).rejects.toThrow("Rejected [REDACTED]");
      expect(requests["thread/start"]).toMatchObject({
        model: expectedModel,
        ephemeral: true,
      });
      expect(requests["turn/start"]).toMatchObject({ model: expectedModel });
      if (pinnedService)
        expect(
          fetchMock.mock.calls.every(([url]) =>
            url.startsWith(baseUrl(pinnedService)),
          ),
        ).toBe(true);
      if (expectedEffort)
        expect(requests["turn/start"]).toHaveProperty("effort", expectedEffort);
      else {
        expect(requests["turn/start"]).not.toHaveProperty("effort");
        expect(helperCatalog).toMatchObject({
          models: [{ slug: expectedModel, context_window: 48_000 }],
        });
        expect(requests["turn/start"]).toMatchObject({
          collaborationMode: {
            settings: {
              model: expectedModel,
              reasoning_effort: null,
            },
          },
        });
      }
      const [, args, options] = vi.mocked(spawn).mock.lastCall!;
      expect(args).toContain(`model_provider="ya_${serviceId}"`);
      expect(args).toContain(
        `model_providers.ya_${serviceId}.base_url="${baseUrl(serviceId)}/v1"`,
      );
      expect(args).toContain(
        `model_providers.ya_${serviceId}.env_key="CODEX_GATEWAY_API_KEY"`,
      );
      expect(args?.join(" ")).not.toContain("sk-helper");
      expect(options).toMatchObject({ env: { CODEX_GATEWAY_API_KEY: key } });
      expect(JSON.stringify(debug.mock.calls)).toContain(
        "Gateway echoed [REDACTED]",
      );
      expect(JSON.stringify(debug.mock.calls)).not.toContain("sk-helper");
    } finally {
      lines.close();
      for (const stream of [stdin, stdout, stderr]) stream.destroy();
      debug.mockRestore();
      launch.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);
