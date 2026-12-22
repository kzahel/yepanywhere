import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "../../../src/sdk/providers/codex-app-server-client.js";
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
