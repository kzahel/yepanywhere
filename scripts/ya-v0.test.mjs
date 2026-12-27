import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  EXIT_BLOCKED_ON_REQUEST,
  EXIT_OBSERVER_TIMEOUT,
  EXIT_SUCCESS,
  EXIT_TRANSPORT_FAILURE,
  EXIT_USAGE,
  resolveConnection,
  runCli,
} from "./ya-v0.mjs";

const scriptPath = fileURLToPath(new URL("./ya-v0.mjs", import.meta.url));

function runCliProc(args, { env = {}, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { PATH: process.env.PATH, ACLI_QUIET: "1", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function parseJsonl(stdout) {
  return stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function createMockServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : null;
      const url = new URL(req.url, "http://localhost");
      handler({ req, res, url, body });
    });
  });
  return server;
}

test("projects lists later pages unless explicitly limited", async () => {
  const server = createMockServer(({ res, url }) => {
    const last = url.searchParams.get("cursor") === "more";
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        items: [{ id: last ? "worker" : "boss" }],
        nextCursor: last ? null : "more",
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const args = [
      "--url",
      `http://127.0.0.1:${server.address().port}`,
      "projects",
    ];
    const all = await runCliProc(args);
    assert.equal(all.status, EXIT_SUCCESS, all.stderr);
    assert.deepEqual(parseJsonl(all.stdout), [
      { id: "boss" },
      { id: "worker" },
    ]);
    const limited = await runCliProc([...args, "--limit", "1"]);
    assert.deepEqual(parseJsonl(limited.stdout), [{ id: "boss" }]);
  } finally {
    server.close();
  }
});

test("resolveConnection enforces strict env precedence and fails closed", () => {
  assert.throws(
    () => resolveConnection({}, {}),
    (err) => err.exitCode === EXIT_TRANSPORT_FAILURE,
  );
  const unixConn = resolveConnection(
    {},
    {
      AGENT_YA_V0_SOCKET: "/tmp/ya.sock",
      AGENT_YA_V0_TOKEN: "tok-1",
      AGENT_SERVER_URL: "http://127.0.0.1:3400",
    },
  );
  assert.equal(unixConn.transport, "unix");
  assert.equal(unixConn.socketPath, "/tmp/ya.sock");
  assert.equal(unixConn.authorization, "Bearer tok-1");
  assert.equal(unixConn.customHeader, false);

  const serverConn = resolveConnection(
    {},
    { AGENT_SERVER_URL: "http://127.0.0.1:3400/", AGENT_SERVER_TOKEN: "srv" },
  );
  assert.equal(serverConn.transport, "http");
  assert.equal(serverConn.baseUrl, "http://127.0.0.1:3400");
  assert.equal(serverConn.authorization, "Bearer srv");
  assert.equal(serverConn.customHeader, true);
});

test("symlinked invocation prints acli: 1 help footer", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ya-v0-link-"));
  try {
    const link = path.join(tmpDir, "ya-v0");
    symlinkSync(scriptPath, link);
    const res = spawnSync(process.execPath, [link, "--help"], {
      encoding: "utf8",
    });
    assert.equal(res.status, EXIT_SUCCESS);
    const lines = res.stdout.trim().split("\n");
    assert.equal(lines.at(-1), "acli: 1");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("new -> receipt -> session_not_ready -> follow -> terminal over Unix socket", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ya-v0-sock-"));
  const sockPath = path.join(tmpDir, "v0.sock");
  let receiptPolls = 0;
  let followPolls = 0;
  let detailPolls = 0;
  let capturedCreate = null;

  const server = createMockServer(({ req, res, url, body }) => {
    assert.equal(req.headers.host, "127.0.0.1");
    assert.equal(req.headers.authorization, "Bearer secret-tok");
    res.setHeader("Content-Type", "application/json");

    if (req.method === "GET" && url.pathname === "/v0/servers/self/projects") {
      res.end(
        JSON.stringify({
          items: [{ id: "proj-1", path: "/work/repo" }],
          nextCursor: null,
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/v0/servers/self/sessions") {
      capturedCreate = { body, key: req.headers["idempotency-key"] };
      res.statusCode = 202;
      res.end(
        JSON.stringify({
          id: "rcpt-1",
          requestId: req.headers["idempotency-key"],
          kind: "createSession",
          state: "dispatching",
          projectId: body.projectId,
          sessionId: null,
          delivery: "unknown",
          completion: "unknown",
        }),
      );
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === "/v0/servers/self/receipts/rcpt-1/follow"
    ) {
      const w = Number(url.searchParams.get("waitMs"));
      assert.ok(
        Number.isInteger(w) && w >= 0 && w <= 4000,
        `invalid waitMs: ${w}`,
      );
      receiptPolls++;
      res.end(
        JSON.stringify({
          cursor: `r${receiptPolls}`,
          changed: true,
          receipt: {
            id: "rcpt-1",
            kind: "createSession",
            state: "accepted",
            projectId: "proj-1",
            sessionId: "sess-42",
            delivery: "consumed",
            completion: "unknown",
          },
        }),
      );
      return;
    }
    if (url.pathname === "/v0/servers/self/sessions/sess-42") {
      detailPolls++;
      res.end(
        JSON.stringify({
          state: detailPolls === 1 ? "in-turn" : "not-running",
        }),
      );
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === "/v0/servers/self/sessions/sess-42/conversation/follow"
    ) {
      followPolls++;
      if (followPolls === 1) {
        res.statusCode = 409;
        res.end(
          JSON.stringify({
            error: { code: "session_not_ready", message: "Launching" },
          }),
        );
        return;
      }
      if (followPolls === 2) {
        res.end(
          JSON.stringify({
            cursor: `c1.${"a".repeat(64)}`,
            changed: true,
            reset: false,
            conversation: {
              sessionId: "sess-42",
              revision: "a".repeat(64),
              activity: "working",
              messages: [],
              pendingRequests: [],
            },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          cursor: `c1.${"b".repeat(64)}`,
          changed: true,
          reset: false,
          conversation: {
            sessionId: "sess-42",
            revision: "b".repeat(64),
            activity: "unknown",
            messages: [
              {
                id: "m-2",
                role: "agent",
                state: "complete",
                truncated: false,
                content: [
                  {
                    kind: "text",
                    format: "markdown",
                    text: "Done implementing.",
                  },
                ],
              },
            ],
            pendingRequests: [],
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found", message: "nope" } }));
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const res = await runCliProc(
      [
        "new",
        "--provider",
        "codex",
        "--cwd",
        "/work/repo/sub",
        "--model",
        "gpt-6.2-astra",
        "--thinking",
        "high",
        "--permission-mode",
        "bypassPermissions",
        "--routing",
        "direct",
        "--api-client",
        "neon-subagent",
        "--boot-none",
        "--stop-on-idle",
        "--wait-timeout",
        "10",
      ],
      {
        env: {
          AGENT_YA_V0_SOCKET: sockPath,
          AGENT_YA_V0_AUTHORIZATION: "Bearer secret-tok",
        },
        input: "Implement X",
      },
    );
    assert.equal(res.status, EXIT_SUCCESS, res.stderr);
    assert.equal(capturedCreate.body.projectId, "proj-1");
    assert.equal(capturedCreate.body.idleTimeoutSeconds, 0);
    assert.equal(capturedCreate.body.model, "gpt-6.2-astra");
    assert.equal(capturedCreate.body.apiClient, "neon-subagent");
    assert.deepEqual(capturedCreate.body.bootInstructions, { text: "" });
    assert.ok(capturedCreate.key && capturedCreate.key.length >= 8);

    const records = parseJsonl(res.stdout);
    const accepted = records.find((r) => r.type === "accepted");
    const terminal = records.find((r) => r.type === "terminal");
    assert.equal(accepted.sessionId, "sess-42");
    assert.equal(terminal.outcome, "completed");
    assert.equal(terminal.text, "Done implementing.");
    assert.equal(detailPolls, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("follow exits 14 on pending request and 13 on observer timeout", async () => {
  const server = createMockServer(({ res, url }) => {
    res.setHeader("Content-Type", "application/json");
    if (
      url.pathname === "/v0/servers/self/sessions/sess-wait/conversation/follow"
    ) {
      res.end(
        JSON.stringify({
          cursor: `c1.${"c".repeat(64)}`,
          changed: true,
          reset: false,
          conversation: {
            sessionId: "sess-wait",
            revision: "c".repeat(64),
            activity: "waiting",
            messages: [],
            pendingRequests: [
              { id: "req-9", kind: "question", canAnswer: false },
            ],
          },
        }),
      );
      return;
    }
    if (url.pathname === "/v0/servers/self/sessions/sess-wait/requests") {
      res.end(
        JSON.stringify({
          items: [
            {
              id: "req-9",
              kind: "question",
              description: "Which option?",
              canRespond: false,
            },
          ],
        }),
      );
      return;
    }
    if (
      url.pathname === "/v0/servers/self/sessions/sess-slow/conversation/follow"
    ) {
      setTimeout(() => {
        res.end(
          JSON.stringify({
            cursor: `c1.${"d".repeat(64)}`,
            changed: false,
            reset: false,
            conversation: {
              sessionId: "sess-slow",
              revision: "d".repeat(64),
              activity: "working",
              messages: [],
              pendingRequests: [],
            },
          }),
        );
      }, 150);
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found", message: "nope" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const blocked = await runCliProc(
      ["follow", "sess-wait", "--timeout", "5"],
      {
        env: { AGENT_SERVER_URL: baseUrl },
      },
    );
    assert.equal(blocked.status, EXIT_BLOCKED_ON_REQUEST, blocked.stderr);
    const blockedRecs = parseJsonl(blocked.stdout);
    const blk = blockedRecs.find((r) => r.type === "blocked");
    assert.equal(blk.requests[0].id, "req-9");
    assert.equal(blk.requests[0].canRespond, false);

    const timedOut = await runCliProc(
      ["follow", "sess-slow", "--timeout", "0.2"],
      {
        env: { AGENT_SERVER_URL: baseUrl },
      },
    );
    assert.equal(timedOut.status, EXIT_OBSERVER_TIMEOUT, timedOut.stderr);
    const outRecs = parseJsonl(timedOut.stdout);
    const exp = outRecs.find((r) => r.type === "waitExpired");
    assert.deepEqual(exp.resume.command.slice(0, 3), [
      "ya-v0",
      "follow",
      "sess-slow",
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("roster does not pass an unfinished list off as the whole one", async () => {
  const server = createMockServer(({ res, url }) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        url.pathname.endsWith("/capabilities")
          ? { sessionBossFilter: true }
          : { items: [], nextCursor: null, catalog: { complete: false } },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const roster = await runCliProc(["roster"], {
      env: { AGENT_SERVER_URL: `http://127.0.0.1:${server.address().port}` },
    });
    assert.equal(roster.status, EXIT_TRANSPORT_FAILURE);
    assert.match(roster.stdout + roster.stderr, /still reading its sessions/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("send resumes a session that is not running, unless the caller's key names the input", async () => {
  const posts = [];
  const server = createMockServer(({ req, res, url, body }) => {
    res.setHeader("Content-Type", "application/json");
    posts.push([url.pathname.split("/").at(-1), body]);
    if (url.pathname.endsWith("/inputs")) {
      res.statusCode = 409;
      res.end(JSON.stringify({ error: { code: "session_not_running" } }));
      return;
    }
    assert.match(req.headers["idempotency-key"], /.{8}/);
    res.end(
      JSON.stringify({
        id: "receipt-1",
        kind: "resumeSession",
        state: "accepted",
        sessionId: "s1",
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = { AGENT_SERVER_URL: `http://127.0.0.1:${server.address().port}` };
  try {
    const sent = await runCliProc(["send", "s1", "--detach"], {
      env,
      input: "go on",
    });
    assert.equal(sent.status, EXIT_SUCCESS, sent.stderr);
    assert.deepEqual(posts, [
      ["inputs", { type: "prompt", text: "go on" }],
      ["resume", { prompt: "go on" }],
    ]);
    posts.length = 0;
    const input = "User representative: Review this.\r\n  Keep indentation.\n";
    for (const [options, header] of [
      [["--prompt", input], "/new-task"],
      [["--above=60%", "--on-exceed", "clear"], "/new-task clear 60%"],
    ]) {
      const task = await runCliProc(
        ["send", "s1", "--detach", "--new-task", ...options],
        { env, input: options.includes("--prompt") ? undefined : input },
      );
      assert.equal(task.status, EXIT_SUCCESS, task.stderr);
      const text = `${header}\n${input}`;
      assert.deepEqual(posts, [
        ["inputs", { type: "prompt", text }],
        ["resume", { prompt: text }],
      ]);
      posts.length = 0;
    }
    for (const prompt of ["  ", "/new-task always\nreview"]) {
      const invalid = await runCliProc(
        ["send", "s1", "--detach", "--new-task", "--prompt", prompt],
        { env },
      );
      assert.equal(invalid.status, EXIT_USAGE);
      assert.deepEqual(posts, []);
    }
    const keyed = await runCliProc(
      ["send", "s1", "--detach", "--idempotency-key", "mine-1234"],
      { env, input: "go on" },
    );
    assert.equal(keyed.status, EXIT_TRANSPORT_FAILURE);
    assert.deepEqual(
      posts.map(([operation]) => operation),
      ["inputs"],
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("invalid idle and new-task options fail before connecting", async () => {
  for (const args of [
    ["new", "--idle-timeout=-1"],
    ["new", "--idle-timeout=NaN"],
    ["new", "--idle-timeout=30", "--stop-on-idle"],
    ["send", "s1", "--stop-on-idle"],
    ["new", "--new-task"],
    ["send", "s1", "--above", "150k"],
    ["send", "s1", "--on-exceed=compact"],
    ["send", "s1", "--new-task", "--compact"],
    ["send", "s1", "--new-task", "--instructions=x"],
    ["send", "s1", "--new-task", "--clear"],
    ["send", "s1", "--new-task", "--on-exceed=delete"],
    ["send", "s1", "--new-task", "--above=101%"],
    ["send", "s1", "--new-task", "--above=0\nclear"],
    ["send", "s1", "--new-task", "--above=0", "--above=60%"],
  ]) {
    await assert.rejects(
      runCli(args, {}),
      { code: "invalid_argument", exitCode: EXIT_USAGE },
      args.join(" "),
    );
  }
});

test("follow outlasts a read that failed after a good one", async () => {
  let reads = 0;
  const server = createMockServer(({ res }) => {
    res.setHeader("Content-Type", "application/json");
    reads++;
    if (reads === 2) {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { code: "controller_unavailable" } }));
      return;
    }
    res.end(
      JSON.stringify({
        cursor: `c1.${String(reads).repeat(64)}`,
        changed: true,
        reset: false,
        conversation: {
          sessionId: "s1",
          revision: String(reads).repeat(64),
          activity: reads === 1 ? "working" : "idle",
          messages: [
            {
              id: "a1",
              role: "agent",
              state: reads === 1 ? "growing" : "complete",
              parts: [{ type: "text", text: "done" }],
            },
          ],
          pendingRequests: [],
        },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const followed = await runCliProc(["follow", "s1", "--timeout", "20"], {
      env: { AGENT_SERVER_URL: `http://127.0.0.1:${server.address().port}` },
    });
    assert.equal(followed.status, EXIT_SUCCESS, followed.stderr);
    assert.equal(reads, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("usage reports every provider's limits and flags windows that already reset", async () => {
  const { server, requests } = createUsageServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const text = await runCliProc(["--url", url, "--text", "usage"]);
    assert.equal(text.status, EXIT_SUCCESS, text.stderr);
    const lines = text.stdout.trim().split("\n");
    assert.match(lines[0], /^claude\taccount\t5h\t87% left\tresets 2999-/);
    assert.match(
      lines[1],
      /^claude\tFable\t168h\t0% left\talready reset 2020-/,
    );
    assert.equal(lines[2], "antigravity\tnot-observed");
    const json = await runCliProc(["--url", url, "usage", "--provider", "x"]);
    assert.equal(parseJsonl(json.stdout)[0].windows.length, 2);
    assert.deepEqual(requests, [
      "/v0/servers/self/provider-usage",
      "/v0/servers/self/provider-usage?provider=x",
    ]);
  } finally {
    server.close();
  }
});

test("scope names a session's conversation file, and new can leave the provider to the model name", async () => {
  const requests = [];
  const server = createMockServer(({ req, res, url, body }) => {
    requests.push([`${req.method} ${url.pathname}${url.search}`, body]);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        req.method === "POST"
          ? {
              id: "r",
              state: "accepted",
              projectId: "p",
              sessionId: "s2",
              launch: {
                provider: "claude",
                model: "opus",
                permissionMode: "auto",
              },
            }
          : {
              sessionId: "s",
              title: "Fix it",
              provider: "codex",
              state: "idle",
              conversationFile: {
                path: "/data/conversations/s.md",
                bytes: 1200,
                updatedAt: "2026-12-25T00:00:00Z",
                complete: true,
                skippedRecords: false,
              },
              firstUserMessage: {
                createdAt: "2026-12-25T00:00:00Z",
                text: "Fix the login",
                truncated: true,
              },
              latestUserMessage: null,
            },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const scope = await runCliProc(["--url", url, "--text", "scope", "s"], {});
    assert.equal(scope.status, EXIT_SUCCESS, scope.stderr);
    assert.match(
      scope.stdout,
      /\nconversation: \/data\/conversations\/s\.md \(1200 bytes\)\n\[first user message \S+\] Fix the login \[…\]\n/,
    );
    const created = await runCliProc(
      [
        "--url",
        url,
        "new",
        "--project",
        "p",
        "--model",
        "opus",
        "--idle-timeout",
        "12.5",
        "--detach",
      ],
      { input: "Look at X" },
    );
    assert.equal(created.status, EXIT_SUCCESS, created.stderr);
    assert.equal(parseJsonl(created.stdout).at(-1).provider, "claude");
    assert.deepEqual(requests, [
      ["GET /v0/servers/self/sessions/s/scope", null],
      [
        "POST /v0/servers/self/sessions",
        {
          projectId: "p",
          prompt: "Look at X",
          model: "opus",
          idleTimeoutSeconds: 12.5,
        },
      ],
    ]);
  } finally {
    server.close();
  }
});

test("new --worktree names the folder, and never starts in the checkout on a server that cannot", async () => {
  for (const supported of [true, false]) {
    const requests = [];
    const server = createMockServer(({ req, res, url, body }) => {
      requests.push([`${req.method} ${url.pathname}`, body?.worktreePath]);
      res.setHeader("Content-Type", "application/json");
      if (url.pathname.endsWith("/capabilities")) {
        res.end(
          JSON.stringify({ createSessionWorktree: supported || undefined }),
        );
        return;
      }
      res.statusCode = 202;
      res.end(JSON.stringify({ id: "r", state: "accepted", sessionId: "s" }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}`;
      const start = (...args) =>
        runCliProc(
          ["--url", url, ...args, "new", "--project", "p", "--detach"].concat(
            "--worktree",
            "../p-feature",
          ),
          { input: "Look at X" },
        );
      const created = await start();
      if (!supported) {
        assert.notEqual(created.status, EXIT_SUCCESS);
        assert.match(created.stdout + created.stderr, /worktree_unsupported/);
        assert.deepEqual(requests, [
          ["GET /v0/servers/self/capabilities", undefined],
        ]);
        continue;
      }
      assert.equal(created.status, EXIT_SUCCESS, created.stderr);
      assert.deepEqual(requests.at(-1), [
        "POST /v0/servers/self/sessions",
        path.resolve("../p-feature"),
      ]);
      // Another server's paths are not relative to this directory.
      await start("--server", "peer");
      assert.deepEqual(requests.at(-1), [
        "POST /v0/servers/peer/sessions",
        "../p-feature",
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("new refuses a blank --worktree before asking the server anything", async () => {
  let requests = 0;
  const server = createMockServer(({ res }) => {
    requests += 1;
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    for (const blank of [
      ["--worktree", ""],
      ["--worktree="],
      ["--worktree", "  "],
    ]) {
      const refused = await runCliProc(
        ["--url", url, "new", "--project", "p", "--detach", ...blank],
        { input: "Look at X" },
      );
      assert.equal(refused.status, EXIT_USAGE);
      assert.match(refused.stdout + refused.stderr, /--worktree needs/);
    }
    assert.equal(requests, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("new --worktree sends another machine's path as it was given", async () => {
  const sent = [];
  const server = createMockServer(({ req, res, body }) => {
    if (body) sent.push([req.headers.host, body.worktreePath]);
    res.setHeader("Content-Type", "application/json");
    res.statusCode = body ? 202 : 200;
    res.end(
      JSON.stringify(
        body
          ? { id: "r", state: "accepted", sessionId: "s" }
          : { createSessionWorktree: true },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    // Every name leads to this server, so the CLI can call it by a remote one.
    const env = {
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(
        'import dns from "node:dns"; const { lookup } = dns; dns.lookup = (host, ...rest) => lookup("127.0.0.1", ...rest);',
      )}`,
    };
    const start = async (host, worktree) => {
      const created = await runCliProc(
        [
          "--url",
          `http://${host}:${port}`,
          "new",
          "--project",
          "p",
          "--detach",
        ].concat("--worktree", worktree),
        { env, input: "Look at X" },
      );
      assert.equal(created.status, EXIT_SUCCESS, created.stderr);
      return sent.at(-1);
    };
    const remote = "ya.example.com";
    for (const given of [
      "/srv/p-feature/",
      "C:\\code\\p-feature",
      "../p-feature",
    ])
      assert.deepEqual(await start(remote, given), [
        `${remote}:${port}`,
        given,
      ]);
    // A name that only starts like a local address is not one.
    assert.equal((await start("127.0.0.1.example.com", "../p"))[1], "../p");
    assert.equal((await start("localhost", "../p"))[1], path.resolve("../p"));
    assert.equal((await start("localhost", "/srv/p/"))[1], "/srv/p/");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("roster lists the sessions under a boss, and never an older server's unfiltered list", async () => {
  for (const supported of [true, false]) {
    const requests = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url);
      res.setHeader("Content-Type", "application/json");
      const second = req.url.includes("cursor=100");
      res.end(
        JSON.stringify(
          req.url.endsWith("/capabilities")
            ? { sessionBossFilter: supported || undefined }
            : {
                items: [
                  {
                    id: second ? "s2" : "s1",
                    state: "waiting-input",
                    provider: "codex",
                    title: "Fix it",
                  },
                ],
                nextCursor: second ? null : "100",
              },
        ),
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}`;
      const roster = await runCliProc(["--url", url, "--text", "roster"], {});
      if (supported) {
        assert.equal(roster.status, EXIT_SUCCESS, roster.stderr);
        assert.equal(
          roster.stdout,
          "s1\twaiting-input\tcodex\tFix it\ns2\twaiting-input\tcodex\tFix it\n",
        );
        assert.match(requests[1], /sessions\?boss=caller&limit=100$/);
      } else {
        assert.notEqual(roster.status, EXIT_SUCCESS);
        assert.equal(requests.length, 1);
      }
    } finally {
      server.close();
    }
  }
});

function createUsageServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        items: [
          {
            provider: "claude",
            status: "observed",
            observedAt: "2026-12-23T00:00:00Z",
            windows: [
              {
                windowMinutes: 300,
                remainingPercent: 87,
                resetsAt: "2999-01-01T00:00:00Z",
              },
              {
                label: "Fable",
                windowMinutes: 10080,
                remainingPercent: 0,
                resetsAt: "2020-01-01T00:00:00Z",
              },
            ],
          },
          { provider: "antigravity", status: "not-observed" },
        ],
      }),
    );
  });
  return { server, requests };
}

test("the read, label, router and schedule commands reach their operations", async () => {
  const calls = [];
  let routed = "accepted";
  const server = createMockServer(({ req, res, url, body }) => {
    calls.push([
      req.method,
      url.pathname.replace("/v0/servers/self", "") + url.search,
      ...(body ? [body] : []),
    ]);
    if (req.method === "POST") assert.ok(req.headers["idempotency-key"]);
    if (url.pathname.endsWith("/help")) {
      res.setHeader("Content-Type", "text/markdown");
      res.end("# Create a schedule");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        id: "x",
        state: routed,
        error: { code: "router_ambiguous", message: "Name a router" },
        items: [{ id: "x" }],
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const run = (args, input) =>
    runCliProc(
      ["--url", `http://127.0.0.1:${server.address().port}`, ...args],
      { input },
    );
  try {
    const schedule = { name: "n" };
    const cases = [
      [["capabilities"], ["GET", "/capabilities"]],
      [["inbox"], ["GET", "/inbox"]],
      [["providers"], ["GET", "/providers?limit=50"]],
      [
        ["session", "s"],
        ["GET", "/sessions/s"],
      ],
      [
        [
          "relationships",
          "s",
          "--related",
          "--limit",
          "5",
          "--related-cursor",
          "c",
        ],
        [
          "GET",
          "/sessions/s/relationships?limit=5&includeRelated=true&relatedLimit=5&relatedCursor=c",
        ],
      ],
      [
        ["label", "s", "a", "b"],
        ["POST", "/sessions/s/metadata", { labels: ["a", "b"] }],
      ],
      [
        ["label", "s", "--clear"],
        ["POST", "/sessions/s/metadata", { labels: null }],
      ],
      [
        ["inbox-visibility", "s", "active-only"],
        ["POST", "/sessions/s/metadata", { inboxVisibility: "active-only" }],
      ],
      [
        ["router-account", "s", "--direct"],
        ["POST", "/sessions/s/router-account", { direct: true }],
      ],
      [
        ["router-account", "s", "--pool", "p", "--account", "a"],
        [
          "POST",
          "/sessions/s/router-account",
          { routerPoolId: "p", routerAccountId: "a" },
        ],
      ],
      [
        ["schedules", "--state", "active"],
        ["GET", "/schedules?state=active&limit=50"],
      ],
      [
        ["schedule", "show", "j"],
        ["GET", "/schedules/j"],
      ],
      [
        ["schedule", "runs", "j"],
        ["GET", "/schedules/j/runs?limit=50"],
      ],
      [
        ["schedule", "pause", "j"],
        ["POST", "/schedules/j/pause", {}],
      ],
      [
        ["schedule", "create"],
        ["POST", "/schedules", schedule],
        JSON.stringify(schedule),
      ],
      [
        ["schedule", "update", "j"],
        ["POST", "/schedules/j/update", schedule],
        JSON.stringify(schedule),
      ],
    ];
    for (const [args, expected, input] of cases) {
      calls.length = 0;
      const result = await run(args, input);
      assert.equal(result.status, EXIT_SUCCESS, args.join(" ") + result.stderr);
      assert.deepEqual(calls, [expected], args.join(" "));
    }
    const shown = await run(["session", "s", "--text"]);
    assert.equal(JSON.parse(shown.stdout).id, "x");
    routed = "failed";
    const refused = await run(["router-account", "s", "--direct"]);
    assert.notEqual(refused.status, EXIT_SUCCESS);

    const help = await run(["api-help", "createSchedule"]);
    assert.equal(help.stdout, "# Create a schedule\n");

    calls.length = 0;
    for (const args of [
      ["label", "s"],
      ["router-account", "s", "--pool", "p"],
      ["router-account", "s", "--direct", "--pool", "p"],
      ["schedule", "pause"],
      ["schedule", "create", "j"],
      ["schedule", "explode", "j"],
      ["send", "s", "--compact", "--attach", "f"],
    ])
      assert.equal((await run(args, "{}")).status, 2, args.join(" "));
    assert.deepEqual(calls, []);
  } finally {
    server.close();
  }
});

test("--attach stages each file in chunks and names it in the prompt", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ya-v0-attach-"));
  const file = path.join(dir, "notes.bin");
  const bytes = Buffer.alloc(128 * 1024 + 5, 7);
  writeFileSync(file, bytes);
  const chunks = [];
  let prompt;
  const server = createMockServer(({ res, url, body }) => {
    res.setHeader("Content-Type", "application/json");
    if (url.pathname.endsWith("/attachments")) {
      assert.equal(
        Number(url.searchParams.get("offset")),
        Buffer.concat(chunks).length,
      );
      chunks.push(Buffer.from(body.data, "base64"));
      const done = Buffer.concat(chunks).length === body.size;
      res.end(JSON.stringify({ attachmentId: done ? "att-1" : null }));
    } else if (url.pathname.endsWith("/inputs")) {
      prompt = body;
      res.end(
        JSON.stringify({
          id: "r",
          state: "accepted",
          sessionId: "s",
        }),
      );
    } else res.end(JSON.stringify({ id: "s", projectId: "p" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await runCliProc([
      "--url",
      `http://127.0.0.1:${server.address().port}`,
      ...["send", "s", "--prompt", "read this", "--attach", file, "--detach"],
    ]);
    assert.equal(result.status, EXIT_SUCCESS, result.stdout + result.stderr);
    assert.deepEqual(Buffer.concat(chunks), bytes);
    assert.deepEqual(prompt.attachmentIds, ["att-1"]);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
