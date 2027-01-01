import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  EXIT_BLOCKED_ON_REQUEST,
  EXIT_NOT_FOUND_OR_DENIED,
  EXIT_OBSERVER_TIMEOUT,
  EXIT_PROVIDER_FAILURE,
  EXIT_SUCCESS,
  EXIT_TRANSPORT_FAILURE,
  EXIT_UNCERTAIN,
  EXIT_USAGE,
  isTemporaryProjectPath,
  normalizeApiClient,
  parseWhen,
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

async function cliAgainst(t, handler) {
  const server = createMockServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  return (args, options) => runCliProc(["--url", url, ...args], options);
}

test("help is compact and all three spellings show focused command help", async () => {
  const top = await runCliProc(["--help"]);
  assert.equal(top.status, EXIT_SUCCESS);
  assert.equal(top.stderr, "");
  assert.ok(Buffer.byteLength(top.stdout) <= 2300);
  assert.match(top.stdout, /acli: 1\n$/);
  assert.equal((await runCliProc(["help"])).stdout, top.stdout);

  const topics = {
    new: [
      "--project",
      "--cwd",
      "--provider",
      "--routing",
      "--model",
      "--prompt",
      "--router-id",
      "--router <id>",
      "--router-pool-id",
      "--pool",
      "--router-account-id",
      "--account <id>",
      "--router-policy",
      "--thinking",
      "--service-tier",
      "--permission-mode <default|acceptEdits|plan|bypassPermissions|auto>",
      "saved New Session defaults",
      "--worktree",
      "--api-client",
      "--title",
      "--attach",
      "--detach",
      "--boot-none",
      "--boot-text",
      "--boot-file",
      "--stop-on-idle",
      "--idle-timeout",
      "--wait-timeout",
      "--no-block-exit",
      "--idempotency-key",
    ],
    send: [
      "--prompt",
      "--new-task",
      "--above",
      "--on-exceed",
      "--compact",
      "--instructions",
      "--detach",
      "--attach",
      "--resolves-wait",
      "--delivery",
      "--steer-after",
    ],
    models: [
      "--provider",
      "--routing",
      "--text",
      "default output is compact",
      "--raw for the full /selection payload",
    ],
    sessions: [
      "--cursor",
      "--all",
      "--project",
      "--cwd",
      "--limit",
      "--api-client",
    ],
    respond: [
      "--approve",
      "--allow",
      "--deny",
      "--detach",
      "--wait-timeout",
      "--timeout",
    ],
    "api-help": ["<operation>", "--topic"],
    "api-schema": ["<operation>", "OpenAPI"],
  };
  for (const [cmd, flags] of Object.entries(topics)) {
    const [full, short, named] = await Promise.all(
      [
        [cmd, "--help"],
        [cmd, "-h"],
        ["help", cmd],
      ].map((args) => runCliProc(args)),
    );
    assert.equal(full.status, EXIT_SUCCESS);
    assert.equal(full.stderr, "");
    assert.deepEqual(short, full);
    assert.deepEqual(named, full);
    assert.ok(full.stdout.startsWith(`Usage: ya-v0 ${cmd}`));
    assert.ok(Buffer.byteLength(full.stdout) <= 900, cmd);
    assert.ok(full.stdout.includes("\n  $ ya-v0 "));
    assert.ok(full.stdout.includes("\nExit: "));
    assert.doesNotMatch(full.stdout, /Core commands/);
    for (const flag of flags)
      assert.ok(full.stdout.includes(flag), `${cmd}: ${flag}`);
  }
  assert.equal(
    (await runCliProc(["help", "no-such-command"])).status,
    EXIT_USAGE,
  );
});

test("models compacts a 12-account AAR selection and preserves the raw response", async (t) => {
  const observedAt = "2026-12-27T10:00:00Z";
  const descriptions =
    "This description comes from the upstream provider catalog. ".repeat(3);
  const sharedModels = Array.from({ length: 8 }, (_, index) => ({
    id: `model-${index}`,
    name: `Model ${index}`,
    description: descriptions,
    supportedReasoningEfforts: ["low", "medium", "high"].map(
      (reasoningEffort) => ({
        reasoningEffort,
        description: descriptions,
      }),
    ),
    defaultReasoningEffort: "medium",
    serviceTiers: [
      { id: "priority", name: "Priority", description: descriptions },
    ],
  }));
  const extraModel = {
    id: "extra",
    name: "Extra",
    defaultEffortLevel: "low",
    supportedEffortLevels: ["low"],
  };
  const quota = {
    observedAt,
    windows: [
      {
        bucket: "weekly",
        usedPercent: 42,
        remainingPercent: 58,
        windowMinutes: 10080,
      },
    ],
  };
  const cooldownUntil = "2026-12-27T11:00:00Z";
  const credits = {
    hasCredits: true,
    unlimited: false,
    balance: "100",
    spendControlReached: false,
    includedUsageAllowed: false,
    observedAt,
  };
  const accounts = Array.from({ length: 12 }, (_, index) => ({
    id: `acct-${index}`,
    displayName: `Account ${index}`,
    routerId: "router1",
    provider: "claude",
    enabled: index !== 0,
    freshness: index === 0 ? "stale" : "fresh",
    catalogAt: observedAt,
    models:
      index === 0
        ? [
            extraModel,
            {
              ...sharedModels[0],
              supportedReasoningEfforts: undefined,
              defaultReasoningEffort: undefined,
              supportedEffortLevels: ["max"],
              supportsAutoMode: true,
              serviceTiers: [{ id: "standard", name: "Standard" }],
            },
          ]
        : sharedModels,
    ...(index % 3 !== 0 ? { quota } : {}),
    ...(index === 0 ? { blocked: "cooldown", cooldownUntil } : {}),
    ...(index === 1 ? { credits, creditUse: "blocked" } : {}),
  }));
  const pool = {
    id: "pool1",
    name: "Primary",
    routerId: "router1",
    accountIds: accounts.map(({ id }) => id),
    policy: "manual",
  };
  const router = {
    label: "Primary",
    kind: "local",
    available: true,
    policies: [{ id: "manual", label: "Manual" }],
    serviceTierSelection: true,
    creditsSelection: true,
    sessionSizeSelection: false,
  };
  const unavailableRouter = {
    label: "Secondary",
    kind: "hosted",
    available: false,
    error: { code: "offline", message: "Router unavailable" },
  };
  const selection = {
    provider: "claude",
    routing: "aar",
    available: true,
    observedAt,
    defaultRouterId: "router1",
    routers: [
      { ...router, routerId: "router1", isDefault: true, observedAt },
      { ...unavailableRouter, routerId: "router2", isDefault: false },
    ],
    policies: [{ id: "manual", label: "Manual" }],
    pools: [{ ...pool, provider: "claude", revision: 1 }],
    accounts,
  };
  const raw = JSON.stringify(selection, null, 1);
  assert.ok(Buffer.byteLength(raw) >= 95_000);
  const run = await cliAgainst(t, ({ res, url }) => {
    assert.equal(
      url.pathname + url.search,
      "/v0/servers/self/selection?provider=claude&routing=aar",
    );
    res.setHeader("Content-Type", "application/json");
    res.end(raw);
  });
  const args = ["models", "--provider", "claude", "--routing", "aar"];
  const [compact, original, plain] = await Promise.all([
    run(args),
    run([...args, "--raw"]),
    run([...args, "--text"]),
  ]);
  for (const result of [compact, original, plain])
    assert.equal(result.status, EXIT_SUCCESS, result.stderr);
  assert.equal(original.stdout, raw);
  const compactBytes = Buffer.byteLength(compact.stdout);
  assert.ok(compactBytes < 6000, `compact output was ${compactBytes} bytes`);
  t.diagnostic(
    `AAR selection: ${Buffer.byteLength(raw)} → ${compactBytes} bytes`,
  );
  const [doc] = parseJsonl(compact.stdout);
  assert.deepEqual(doc, {
    provider: "claude",
    routing: "aar",
    available: true,
    observedAt,
    defaultRouterId: "router1",
    routers: [
      { id: "router1", ...router },
      { id: "router2", ...unavailableRouter },
    ],
    policies: selection.policies,
    pools: [pool],
    models: [
      {
        id: "extra",
        name: "Extra",
        efforts: ["low"],
        defaultEffort: "low",
        serviceTiers: [],
      },
      {
        id: "model-0",
        name: "Model 0",
        efforts: ["max", "low", "medium", "high"],
        defaultEffort: "medium",
        serviceTiers: [
          { id: "standard", name: "Standard" },
          { id: "priority", name: "Priority" },
        ],
        supportsAutoMode: true,
      },
      ...sharedModels.slice(1).map(({ id, name }) => ({
        id,
        name,
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        serviceTiers: [{ id: "priority", name: "Priority" }],
      })),
    ],
    accounts: accounts.map(
      (
        { id, displayName, routerId, enabled, freshness, models, quota },
        index,
      ) => ({
        id,
        displayName,
        routerId,
        enabled,
        freshness,
        modelIds: models.map((model) => model.id),
        ...(quota ? { quota } : {}),
        ...(index === 0 ? { blocked: "cooldown", cooldownUntil } : {}),
        ...(index === 1 ? { credits, creditUse: "blocked" } : {}),
      }),
    ),
  });
  const lines = plain.stdout.trim().split("\n");
  assert.deepEqual(
    lines.map((line) => line.split("\t")[0]),
    doc.models.map(({ id }) => id),
  );
  assert.equal(
    lines[1],
    "model-0\tefforts=max,low,medium,high\ttiers=standard,priority",
  );
});

test("direct models keep identity and catalog while compacting reasoning efforts", async (t) => {
  const selection = {
    provider: "codex",
    routing: "direct",
    available: true,
    catalog: { source: "live" },
    models: [
      {
        id: "model",
        name: "Model",
        resolvedModel: "resolved",
        supportedReasoningEfforts: [
          { reasoningEffort: "high", description: "Verbose" },
        ],
      },
      { id: "other", name: "Other", supportedEffortLevels: ["low"] },
    ],
  };
  const run = await cliAgainst(t, ({ res, url }) => {
    assert.equal(url.searchParams.get("routing"), "direct");
    res.end(JSON.stringify(selection));
  });
  const args = ["models", "--provider", "codex"];
  const [compact, plain] = await Promise.all([
    run(args),
    run([...args, "--text"]),
  ]);
  assert.equal(compact.status, EXIT_SUCCESS, compact.stderr);
  assert.equal(plain.status, EXIT_SUCCESS, plain.stderr);
  assert.deepEqual(JSON.parse(compact.stdout), {
    ...selection,
    models: [
      { ...selection.models[0], supportedReasoningEfforts: ["high"] },
      selection.models[1],
    ],
  });
  assert.equal(
    plain.stdout,
    "model (resolved)\tefforts=high\nother\tefforts=low\n",
  );
});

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

test("sessions resumes a page and --all reuses the page size and filters", async (t) => {
  const queries = [];
  const run = await cliAgainst(t, ({ res, url }) => {
    assert.equal(url.pathname, "/v0/servers/self/sessions");
    queries.push(Object.fromEntries(url.searchParams));
    const cursor = Number(url.searchParams.get("cursor") ?? 0);
    res.end(
      JSON.stringify({
        items: [
          { id: `s${cursor}`, apiClient: "cli" },
          { id: `excluded${cursor}`, apiClient: "other" },
        ],
        nextCursor: cursor < 2 || cursor >= 90 ? String(cursor + 1) : null,
        catalog: { complete: cursor !== 0 },
      }),
    );
  });
  const args = [
    "sessions",
    "--project",
    "p",
    "--limit",
    "2",
    "--api-client",
    "cli",
  ];
  const ids = (result) => {
    assert.equal(result.status, EXIT_SUCCESS, result.stderr);
    return parseJsonl(result.stdout).map(({ id }) => id);
  };

  const first = await run(args);
  assert.deepEqual(ids(first), ["s0"]);
  assert.equal(
    first.stderr,
    "# more sessions available: pass --cursor 1 or --all. catalog incomplete, so missing entries are uncertain\n",
  );
  assert.deepEqual(queries.splice(0), [{ projectId: "p", limit: "2" }]);

  const next = await run([...args, "--cursor", "1"]);
  assert.deepEqual(ids(next), ["s1"]);
  assert.equal(
    next.stderr,
    "# more sessions available: pass --cursor 2 or --all\n",
  );
  assert.deepEqual(queries.splice(0), [
    { projectId: "p", limit: "2", cursor: "1" },
  ]);

  const all = await run([...args, "--all"]);
  assert.deepEqual(ids(all), ["s0", "s1", "s2"]);
  assert.equal(
    all.stderr,
    "# catalog incomplete, so missing entries are uncertain\n",
  );
  assert.deepEqual(queries.splice(0), [
    { projectId: "p", limit: "2" },
    { projectId: "p", limit: "2", cursor: "1" },
    { projectId: "p", limit: "2", cursor: "2" },
  ]);

  const rest = await run([...args, "--all", "--cursor", "1"]);
  assert.deepEqual(ids(rest), ["s1", "s2"]);
  assert.equal(rest.stderr, "");
  queries.length = 0;

  const capped = await run([...args, "--all", "--cursor", "90"]);
  const listed = ids(capped);
  assert.equal(listed.length, 50);
  assert.equal(listed.at(-1), "s139");
  assert.equal(queries.length, 50);
  assert.match(capped.stderr, /--cursor 140 --all \(50-page cap reached\)/);
});

test("sessions --all emits the first row per ID and stops at a repeated cursor", async (t) => {
  const cursors = [];
  const run = await cliAgainst(t, ({ res, url }) => {
    const cursor = url.searchParams.get("cursor");
    cursors.push(cursor);
    const first = cursor === "1";
    res.end(
      JSON.stringify({
        items: first
          ? [{ id: "s1", title: "First" }]
          : [{ id: "s1", title: "Moved" }, { id: "s2" }],
        nextCursor: first ? "2" : "1",
      }),
    );
  });
  const result = await run(["sessions", "--all", "--cursor", "1"]);
  assert.equal(result.status, EXIT_SUCCESS, result.stderr);
  assert.deepEqual(cursors, ["1", "2"]);
  assert.deepEqual(parseJsonl(result.stdout), [
    { id: "s1", title: "First" },
    { id: "s2" },
  ]);
  assert.match(result.stderr, /pagination stopped because cursor 1 repeated/);
});

test("new accepts router selection aliases and rejects mixed spellings", async (t) => {
  const bodies = [];
  const run = await cliAgainst(t, ({ req, res, url, body }) => {
    assert.equal(req.method, "POST");
    assert.equal(url.pathname, "/v0/servers/self/sessions");
    bodies.push(body);
    res.end(
      JSON.stringify({
        id: "r",
        kind: "createSession",
        state: "accepted",
        sessionId: "s",
      }),
    );
  });
  const canonical = ["--router-id", "--router-pool-id", "--router-account-id"];
  const aliases = ["--router", "--pool", "--account"];
  for (const [router, pool, account] of [canonical, aliases]) {
    const result = await run([
      "new",
      "--project",
      "p",
      "--provider",
      "claude",
      "--model",
      "opus",
      "--routing",
      "aar",
      router,
      "router1",
      pool,
      "pool1",
      account,
      "a1",
      "--router-policy",
      "manual",
      "--prompt",
      "Hi",
      "--detach",
    ]);
    assert.equal(result.status, EXIT_SUCCESS, result.stderr);
  }
  for (const [index, flag] of canonical.entries()) {
    const alias = aliases[index];
    const result = await run([
      "new",
      "--project",
      "p",
      "--prompt",
      "Hi",
      flag,
      "same-id",
      alias,
      "same-id",
    ]);
    assert.equal(result.status, EXIT_USAGE, result.stderr);
    assert.match(
      JSON.parse(result.stderr).error.message,
      new RegExp(`${flag} and ${alias}`),
    );
  }
  const expected = {
    projectId: "p",
    provider: "claude",
    model: "opus",
    routerId: "router1",
    routerPoolId: "pool1",
    routerAccountId: "a1",
    routerPolicy: "manual",
    prompt: "Hi",
  };
  assert.deepEqual(bodies, [expected, expected]);
  const badRouting = await run([
    "new",
    "--project",
    "p",
    "--prompt",
    "Hi",
    "--routing",
    "bogus",
  ]);
  assert.equal(badRouting.status, EXIT_USAGE, badRouting.stderr);
});

test("respond, cancel and stop follow their receipt by default and detach on request", async (t) => {
  const calls = [];
  let terminal = "accepted";
  const run = await cliAgainst(t, ({ req, res, url, body }) => {
    calls.push([req.method, url.pathname, body, url.searchParams.get("after")]);
    const receipt = { id: "r", sessionId: "s", state: "dispatching" };
    if (req.method === "POST") {
      assert.equal(req.headers["idempotency-key"], "control-key");
      res.statusCode = 202;
      res.end(JSON.stringify(receipt));
    } else {
      const after = url.searchParams.get("after");
      const state = after === "c1" ? terminal : "queued";
      res.end(
        JSON.stringify({
          cursor: after ? "c2" : "c1",
          receipt: { ...receipt, state },
        }),
      );
    }
  });
  const base = "/v0/servers/self";
  const operations = [
    [
      ["respond", "s", "req/1", "--approve"],
      "requests/req%2F1/response",
      { response: "approve" },
    ],
    [["cancel", "s"], "cancel", {}],
    [["stop", "s"], "stop", {}],
  ];
  for (const [args, operation, body] of operations) {
    const post = ["POST", `${base}/sessions/s/${operation}`, body, null];
    const keyed = [...args, "--idempotency-key", "control-key"];
    const waited = await run(keyed);
    assert.equal(waited.status, EXIT_SUCCESS, waited.stderr);
    assert.deepEqual(
      parseJsonl(waited.stdout).map(
        (record) => record.receipt?.state ?? record.state,
      ),
      ["dispatching", "queued", "accepted", "accepted"],
    );
    assert.deepEqual(calls.splice(0), [
      post,
      ["GET", `${base}/receipts/r/follow`, null, null],
      ["GET", `${base}/receipts/r/follow`, null, "c1"],
    ]);

    const detached = await run([...keyed, "--detach"]);
    assert.equal(detached.status, EXIT_SUCCESS, detached.stderr);
    assert.deepEqual(parseJsonl(detached.stdout), [
      { id: "r", sessionId: "s", state: "dispatching" },
    ]);
    assert.deepEqual(calls.splice(0), [post]);
  }

  for (const [state, code] of [
    ["failed", EXIT_PROVIDER_FAILURE],
    ["uncertain", EXIT_UNCERTAIN],
  ]) {
    terminal = state;
    const result = await run([
      "respond",
      "s",
      "req1",
      "--deny",
      "--idempotency-key",
      "control-key",
      "--timeout",
      "0",
    ]);
    assert.equal(result.status, code, result.stderr);
    assert.equal(parseJsonl(result.stdout).at(-1).receipt.state, state);
    assert.deepEqual(calls.splice(0)[0][2], { response: "deny" });
  }
});

test("respond answers a question in the order requests lists its parts", async (t) => {
  const posted = [];
  const run = await cliAgainst(t, ({ req, res, body }) => {
    if (req.method === "POST") {
      posted.push(body);
      res.statusCode = 202;
      res.end(JSON.stringify({ id: "r", state: "dispatching" }));
    } else
      res.end(
        JSON.stringify({
          items: [
            {
              id: "req1",
              kind: "question",
              toolInput: {
                questions: [
                  { id: "q1", question: "A?" },
                  { id: "", question: "B?" },
                ],
              },
            },
            { id: "perm1", kind: "permission", toolInput: { command: "ls" } },
          ],
        }),
      );
  });
  const respond = (request, ...args) =>
    run(["respond", "s", request, ...args, "--detach"]);
  const answered = await respond("req1", "--answer", "x", "--answer", "y");
  assert.equal(answered.status, EXIT_SUCCESS, answered.stderr);
  const several = await respond("req1", "--answers", '{"q1":["x","z"]}');
  assert.equal(several.status, EXIT_SUCCESS, several.stderr);
  assert.deepEqual(posted, [
    { response: "approve", answers: { q1: "x", "B?": "y" } },
    { response: "approve", answers: { q1: ["x", "z"] } },
  ]);
  for (const args of [
    ["req1", "--answer", "x"],
    ["req1", "--answers", "x"],
    ["req1", "--answer", "x", "--answer", "y", "--deny"],
    ["gone", "--answer", "x"],
  ])
    assert.notEqual((await respond(...args)).status, EXIT_SUCCESS);
  for (const [args, message] of [
    [["req1", "--answer", "x", "--answers", "{}"], /either --answer or/],
    [["perm1", "--answer", "x"], /asks for permission/],
  ]) {
    const refused = await respond(...args);
    assert.equal(refused.status, EXIT_USAGE);
    assert.match(refused.stderr + refused.stdout, message);
  }
  assert.equal(posted.length, 2);
});

test("read --around asks for the messages near one", async (t) => {
  const queries = [];
  const run = await cliAgainst(t, ({ res, url }) => {
    queries.push(Object.fromEntries(url.searchParams));
    res.end(JSON.stringify({ sessionId: "s", activity: "idle", messages: [] }));
  });
  const read = (...args) => run(["read", "s", ...args]);
  assert.equal((await read("--around", "m:1", "--before", "0")).status, 0);
  assert.deepEqual(queries, [{ around: "m:1", before: "0" }]);
  assert.equal(
    (await read("--around", "m", "--after", "11")).status,
    EXIT_USAGE,
  );
});

test("search counts ages back from now and follows pages, empty ones too", async (t) => {
  const queries = [];
  const pages = [
    { items: [], nextCursor: "20", coverage: { titleOnly: ["grok"] } },
    {
      items: [
        {
          sessionId: "s",
          provider: "claude",
          title: "T",
          updatedAt: "2027-01-01T00:00:00.000Z",
          matchCount: 1,
          matches: [{ field: "user", messageId: "m:1", preview: "a\nneedle" }],
        },
      ],
      nextCursor: null,
      coverage: { titleOnly: [] },
    },
  ];
  const run = await cliAgainst(t, ({ res, url }) => {
    const page = pages[queries.length];
    queries.push(Object.fromEntries(url.searchParams));
    const coverage = { searched: 20, candidates: 40, unread: [] };
    res.end(
      JSON.stringify({ ...page, coverage: { ...coverage, ...page.coverage } }),
    );
  });
  const found = await run([
    ...["search", "a", "needle", "--since", "3d", "--before", "1h"],
    ...["--provider", "claude", "--text"],
  ]);
  assert.equal(found.status, 0, found.stderr);
  assert.match(found.stdout, /ya-v0 read s --around m:1/);
  assert.match(found.stderr, /searched 40 of 40 .* only titles .* grok/);
  const [first, second] = queries;
  assert.equal(first.q, "a needle");
  assert.equal(
    Date.parse(first.before) - Date.parse(first.since),
    71 * 3_600_000,
  );
  assert.ok(Date.parse(first.before) < Date.now() - 3_500_000);
  // The range must not move between pages.
  assert.deepEqual(second, { ...first, cursor: "20" });
  assert.equal((await run(["search"])).status, EXIT_USAGE);
});

test("control follow failure after a 202 keeps the receipt and target", async (t) => {
  const receipt = { id: "accepted-1", state: "dispatching" };
  const calls = [];
  const run = await cliAgainst(t, ({ req, res, url }) => {
    calls.push([req.method, url.pathname]);
    if (req.method === "POST") {
      res.statusCode = 202;
      res.end(JSON.stringify(receipt));
    } else if (url.pathname.includes("/peer/")) {
      res.write('{"receipt":', () => res.destroy());
    } else {
      res.statusCode = 404;
      res.end(
        JSON.stringify({
          error: { code: "receipt_not_found", message: "Receipt expired" },
        }),
      );
    }
  });
  for (const [server, args, operation, text] of [
    [
      "self",
      ["respond", "s", "req", "--allow"],
      "requests/req/response",
      false,
    ],
    ["peer", ["cancel", "s"], "cancel", false],
    ["peer", ["stop", "s"], "stop", true],
  ]) {
    const target = server === "self" ? [] : ["--server", server];
    const result = await run([...target, ...args, ...(text ? ["--text"] : [])]);
    const command = ["ya-v0", ...target, "receipt", receipt.id, "--follow"];
    assert.equal(result.status, EXIT_UNCERTAIN, result.stderr);
    assert.deepEqual(
      parseJsonl(result.stdout),
      text ? [] : [{ type: "receipt", receipt }],
    );
    const { error } = JSON.parse(result.stderr);
    assert.equal(error.code, "uncertain_after_acceptance");
    assert.equal(
      error.details.followError,
      server === "self" ? "receipt_not_found" : "transport_error",
    );
    assert.equal(error.details.receiptId, receipt.id);
    assert.deepEqual(error.details.resume.command, command);
    assert.ok(error.message.includes(command.join(" ")), error.message);
    assert.deepEqual(calls.splice(0), [
      ["POST", `/v0/servers/${server}/sessions/s/${operation}`],
      ["GET", `/v0/servers/${server}/receipts/${receipt.id}/follow`],
    ]);
  }
});

test("control receipt timeout aliases report how to keep observing", async (t) => {
  const waitTimes = [];
  const run = await cliAgainst(t, ({ req, res, url }) => {
    const receipt = { id: "r", state: "dispatching" };
    if (req.method === "POST") {
      res.statusCode = 202;
      res.end(JSON.stringify(receipt));
    } else {
      const waitMs = Number(url.searchParams.get("waitMs"));
      waitTimes.push(waitMs);
      setTimeout(() => res.end(JSON.stringify({ receipt })), waitMs);
    }
  });
  for (const [option, target] of [
    ["--wait-timeout", []],
    ["--timeout", ["--server", "peer"]],
  ]) {
    const result = await run([...target, "cancel", "s", option, "0.2"]);
    assert.equal(result.status, EXIT_UNCERTAIN, result.stderr);
    assert.ok(
      waitTimes.length > 0 && waitTimes.every((ms) => ms >= 100 && ms <= 200),
    );
    waitTimes.length = 0;
    const command = ["ya-v0", ...target, "receipt", "r", "--follow"];
    const { error } = JSON.parse(result.stderr);
    assert.equal(error.details.followError, "observer_timeout");
    assert.ok(error.message.includes(command.join(" ")), error.message);
    assert.deepEqual(parseJsonl(result.stdout).at(-1), {
      type: "waitExpired",
      phase: "receipt",
      receiptId: "r",
      state: "dispatching",
      resume: { command },
    });
  }
});

test("API documentation forwards operation and topic selectors to local and peer routes", async (t) => {
  const topics = ["sessions", "create", "control", "schedules", "errors"];
  const calls = [];
  const run = await cliAgainst(t, ({ res, url }) => {
    calls.push([url.pathname, Object.fromEntries(url.searchParams)]);
    if (url.pathname.endsWith("/help")) {
      const topic = url.searchParams.get("topic");
      if (
        topic !== null &&
        (!topics.includes(topic) || url.searchParams.has("operation"))
      ) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { code: "invalid_request" } }));
        return;
      }
      res.setHeader("Content-Type", "text/markdown");
      res.end(`# Documentation${topic ? `: ${topic}` : ""}`);
    } else res.end(JSON.stringify({ openapi: "3.1.0" }));
  });
  for (const [args, expectedPath, query] of [
    [
      ["api-schema", "createSession"],
      "/v0/schema",
      { operation: "createSession" },
    ],
    [["api-schema"], "/v0/schema", {}],
    [
      ["--server", "peer", "api-schema", "respond"],
      "/v0/servers/peer/schema",
      { operation: "respond" },
    ],
    ...topics.map((topic) => [
      ["api-help", "--topic", topic],
      "/v0/servers/self/help",
      { topic },
    ]),
    [
      ["--server", "peer", "api-help", "--topic", "control"],
      "/v0/servers/peer/help",
      { topic: "control" },
    ],
    [
      ["--server", "peer", "api-help", "respond"],
      "/v0/servers/peer/help",
      { operation: "respond" },
    ],
  ]) {
    const result = await run(args);
    assert.equal(result.status, EXIT_SUCCESS, result.stderr);
    assert.deepEqual(calls.splice(0), [[expectedPath, query]]);
    if (expectedPath.endsWith("/help"))
      assert.equal(
        result.stdout,
        `# Documentation${query.topic ? `: ${query.topic}` : ""}\n`,
      );
    else assert.deepEqual(JSON.parse(result.stdout), { openapi: "3.1.0" });
  }
  const help = await runCliProc(["api-help", "--help"]);
  const example = help.stdout.match(/^ {2}\$ ya-v0 (api-help --topic \S+)$/m);
  assert.ok(example, help.stdout);
  const result = await run(example[1].split(" "));
  assert.equal(result.status, EXIT_SUCCESS, result.stderr);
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

test("the CLI runs as a standalone packaged file through a symlink", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ya-v0-link-"));
  try {
    const bundled = path.join(tmpDir, "ya-v0.mjs");
    copyFileSync(scriptPath, bundled);
    const link = path.join(tmpDir, "ya-v0");
    symlinkSync(bundled, link);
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
      url.pathname === "/v0/servers/peer/sessions/sess-slow/conversation/follow"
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
      ["--server", "peer", "follow", "sess-slow", "--timeout", "0.2"],
      {
        env: { AGENT_SERVER_URL: baseUrl },
      },
    );
    assert.equal(timedOut.status, EXIT_OBSERVER_TIMEOUT, timedOut.stderr);
    const outRecs = parseJsonl(timedOut.stdout);
    const exp = outRecs.find((r) => r.type === "waitExpired");
    assert.deepEqual(exp.resume.command, [
      "ya-v0",
      "--server",
      "peer",
      "follow",
      "sess-slow",
      "--after",
      `c1.${"d".repeat(64)}`,
      "--timeout",
      "0.2",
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
      ["inputs", { type: "prompt", text: "go on", delivery: "steer" }],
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

test("wait durations and times become RFC 3339", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  const when = (value) => parseWhen(value, "--eta", now);
  assert.equal(when("30m"), "2026-12-28T12:30:00.000Z");
  assert.equal(when("4h"), "2026-12-28T16:00:00.000Z");
  assert.equal(when("2d"), "2026-12-30T12:00:00.000Z");
  assert.equal(when("1.5h"), "2026-12-28T13:30:00.000Z");
  assert.equal(when("1h30m"), "2026-12-28T13:30:00.000Z");
  assert.equal(when("2026-12-29T09:00:00+01:00"), "2026-12-29T08:00:00.000Z");
  // A leap day is real, and an offset may move the UTC date off it.
  assert.equal(when("2028-02-29T00:30:00+01:00"), "2028-02-28T23:30:00.000Z");
  for (const value of [
    "",
    "30",
    "4 hours",
    "-4h",
    "2026-12-29",
    "2026-12-29T09:00:00",
    "2026-13-45T09:00:00Z",
    "2027-02-29T09:00:00Z",
    "2027-02-30T09:00:00+01:00",
    "2027-04-31T09:00:00Z",
    "2027-04-00T09:00:00Z",
    "2027-01-01T25:00:00Z",
    "99999999999w",
  ])
    assert.throws(() => when(value), { exitCode: EXIT_USAGE }, value);
});

test("wait commands use the calling session and send the API's fields", async (t) => {
  const calls = [];
  let bound = "own";
  let sessionWaits = true;
  let label = "Eval";
  const run = await cliAgainst(t, ({ req, res, url, body }) => {
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/v0/me")
      return res.end(
        JSON.stringify({
          session: bound === undefined ? null : { id: bound },
          server: { id: "A" },
        }),
      );
    if (url.pathname.endsWith("/capabilities"))
      return res.end(JSON.stringify({ sessionWaits }));
    calls.push([
      req.method,
      url.pathname.replace("/v0/servers/self/sessions/", "") + url.search,
      ...(body ? [body] : []),
    ]);
    if (req.method === "POST") assert.ok(req.headers["idempotency-key"]);
    const wait = {
      waitId: "job/1",
      status: "pending",
      label,
      overdue: true,
      expiresAt: "2026-12-29T12:00:00.000Z",
    };
    res.end(JSON.stringify(req.method === "GET" ? { items: [wait] } : wait));
  });
  const at = "2026-12-29T09:00:00.000Z";
  const cases = [
    [
      ["wait", "add", "--label", "Eval"],
      ["POST", "own/waits", { source: "custom", label: "Eval" }],
    ],
    [
      [
        "wait",
        "add",
        "--session",
        "s1",
        "--label",
        "Eval",
        "--wait-id",
        "job/1",
        "--source",
        "agentctl",
        "--summary",
        "Runs",
        "--eta",
        at,
        "--expires",
        at,
        "--resource",
        "gpu0",
        "--resource",
        "gpu1",
        "--log",
        "/r/log",
        "--state",
        "/r/s.json",
        "--inspect",
        "page:url:https://ci.example/r?a=b:c",
        "--unit",
        "eval.service",
        "--pid",
        "42",
      ],
      [
        "POST",
        "s1/waits",
        {
          source: "agentctl",
          label: "Eval",
          waitId: "job/1",
          summary: "Runs",
          expectedAt: at,
          expiresAt: at,
          resources: ["gpu0", "gpu1"],
          inspect: [
            { label: "log", kind: "log", path: path.resolve("/r/log") },
            { label: "state", kind: "json", path: path.resolve("/r/s.json") },
            {
              label: "page",
              kind: "url",
              path: "https://ci.example/r?a=b:c",
            },
          ],
          liveness: {
            kind: "pid",
            pid: 42,
            unit: "eval.service",
            host: os.hostname(),
          },
        },
      ],
    ],
    [
      ["wait", "list"],
      ["GET", "own/waits?limit=50"],
    ],
    [
      ["wait", "list", "--status", "resolved"],
      ["GET", "own/waits?status=resolved&limit=50"],
    ],
    [
      ["waits", "--session", "s1", "--all"],
      ["GET", "s1/waits?status=all&limit=50"],
    ],
    [
      ["wait", "add", "--label", "Eval", "--keep-alive"],
      [
        "POST",
        "own/waits",
        { source: "custom", label: "Eval", keepAlive: true },
      ],
    ],
    [
      ["wait", "update", "job/1", "--eta", at],
      ["POST", "own/waits/job%2F1/update", { expectedAt: at }],
    ],
    [
      ["wait", "resolve", "job/1"],
      ["POST", "own/waits/job%2F1/resolve", {}],
    ],
    [
      ["wait", "resolve", "j", "--status", "failed", "--outcome", "OOM"],
      ["POST", "own/waits/j/resolve", { status: "failed", outcome: "OOM" }],
    ],
  ];
  for (const [args, expected] of cases) {
    calls.length = 0;
    const result = await run(args);
    assert.equal(result.status, EXIT_SUCCESS, args.join(" ") + result.stderr);
    assert.deepEqual(calls, [expected], args.join(" "));
  }
  assert.equal(
    (await run(["waits", "--text"])).stdout,
    "job/1\tpending (overdue)\tEval\texpires=2026-12-29T12:00:00.000Z\n",
  );
  label = "a\nb\tc\r\x1b[31mred\x07\x7f\x9b2J\u2028é";
  assert.equal(
    (await run(["waits", "--text"])).stdout.split("\t")[2],
    "a\\nb\\tc\\r\\u001b[31mred\\u0007\\u007f\\u009b2J\\u2028é",
  );
  assert.equal(JSON.parse((await run(["waits"])).stdout).label, label);

  calls.length = 0;
  for (const args of [
    ["wait"],
    ["wait", "explode"],
    ["wait", "add"],
    ["wait", "add", "job", "--label", "Eval"],
    ["wait", "add", "--label", "Eval", "--eta", "soon"],
    ["wait", "add", "--label", "Eval", "--pid", "me"],
    ["wait", "add", "--label", "Eval", "--inspect", "log:/r/log"],
    ["wait", "update", "job"],
    ["wait", "resolve"],
    ["wait", "list", "--all", "--status", "pending"],
    ["wait", "list", "--server", "B"],
  ])
    assert.equal((await run(args)).status, EXIT_USAGE, args.join(" "));
  bound = undefined;
  assert.equal((await run(["wait", "list"])).status, EXIT_USAGE);
  sessionWaits = undefined;
  assert.equal(
    (await run(["wait", "add", "--session", "s1", "--label", "Eval"])).status,
    EXIT_NOT_FOUND_OR_DENIED,
  );
  assert.deepEqual(calls, []);
});

test("send names the waits it answers, also when it has to resume", async (t) => {
  const posts = [];
  let running = true;
  let sessionWaits = true;
  const run = await cliAgainst(t, ({ req, res, url, body }) => {
    res.setHeader("Content-Type", "application/json");
    if (url.pathname.endsWith("/capabilities"))
      return res.end(JSON.stringify({ sessionWaits }));
    if (url.pathname.endsWith("/sessions/s1"))
      return res.end(JSON.stringify({ id: "s1", state: "idle" }));
    assert.equal(req.method, "POST");
    posts.push([url.pathname.split("/sessions/s1/")[1], body]);
    const fail = (status, code) => {
      res.statusCode = status;
      res.end(JSON.stringify({ error: { code } }));
    };
    if (url.pathname.endsWith("/inputs") && !running)
      return fail(409, "session_not_running");
    if (url.pathname.endsWith("/a/resolve"))
      return fail(409, "wait_already_resolved");
    if (url.pathname.endsWith("/c/resolve")) return fail(403, "forbidden");
    res.end(JSON.stringify({ id: "r", state: "accepted", sessionId: "s1" }));
  });
  const send = (...waits) =>
    run([
      "send",
      "s1",
      "--detach",
      "--prompt",
      "Done",
      ...waits.flatMap((id) => ["--resolves-wait", id]),
    ]);
  const prompt = { type: "prompt", text: "Done", delivery: "steer" };
  assert.equal((await send("a", "b")).status, EXIT_SUCCESS);
  assert.deepEqual(posts, [
    ["inputs", { ...prompt, resolvesWaitIds: ["a", "b"] }],
  ]);

  running = false;
  posts.length = 0;
  const resumed = await send("a", "c", "b");
  assert.equal(resumed.status, EXIT_SUCCESS, resumed.stderr);
  assert.deepEqual(posts, [
    ["inputs", { ...prompt, resolvesWaitIds: ["a", "c", "b"] }],
    ["resume", { prompt: "Done" }],
    ["waits/a/resolve", {}],
    ["waits/c/resolve", {}],
    ["waits/b/resolve", {}],
  ]);
  assert.match(resumed.stderr, /wait c was not resolved/);
  const accepted = JSON.parse(resumed.stdout.trim().split("\n").at(-1));
  assert.equal(accepted.type, "accepted");
  assert.deepEqual(accepted.unresolvedWaitIds, ["c"]);
  assert.equal(accepted.waitResolutionErrors.length, 1);
  assert.equal(accepted.waitResolutionErrors[0].waitId, "c");
  assert.equal(accepted.waitResolutionErrors[0].code, "forbidden");
  assert.ok(accepted.waitResolutionErrors[0].message);
  assert.doesNotMatch((await send("b")).stdout, /unresolvedWaitIds/);
  assert.doesNotMatch(resumed.stderr, /wait [ab] was/);

  sessionWaits = undefined;
  posts.length = 0;
  assert.equal((await send("a")).status, EXIT_NOT_FOUND_OR_DENIED);
  assert.deepEqual(posts, []);
});

test("a peer's stopped session is not resumed when its waits could not settle", async (t) => {
  const posts = [];
  let operations = ["resumeSession"];
  const run = await cliAgainst(t, ({ req, res, url, body }) => {
    res.setHeader("Content-Type", "application/json");
    const answers = {
      "/v0/me": { server: { id: "A" } },
      capabilities: { sessionWaits: true },
      access: { operations },
    };
    const known =
      answers[url.pathname] ?? answers[url.pathname.split("/").at(-1)];
    if (req.method === "GET") return res.end(JSON.stringify(known));
    posts.push([url.pathname.split("/sessions/s1/")[1], body]);
    if (url.pathname.endsWith("/inputs")) {
      res.statusCode = 409;
      return res.end(
        JSON.stringify({ error: { code: "session_not_running" } }),
      );
    }
    res.end(JSON.stringify({ id: "r", state: "accepted", sessionId: "s1" }));
  });
  const send = async (server, waitId) => {
    posts.length = 0;
    const args = ["send", "s1", "--server", server, "--detach"];
    const result = await run([
      ...args,
      "--prompt",
      "Done",
      "--resolves-wait",
      waitId,
    ]);
    return { ...result, sent: posts.map(([operation]) => operation) };
  };
  for (const waitId of ["group/job", "job"]) {
    const refused = await send("B", waitId);
    assert.equal(refused.status, EXIT_NOT_FOUND_OR_DENIED, waitId);
    assert.deepEqual(refused.sent, ["inputs"], waitId);
    assert.match(refused.stderr, /Nothing was sent/);
  }
  operations = ["resumeSession", "resolveWait"];
  assert.deepEqual((await send("B", "job")).sent, [
    "inputs",
    "resume",
    "waits/job/resolve",
  ]);
  // The local server's own id is not a peer, and its paths take a slash.
  operations = [];
  assert.deepEqual((await send("A", "group/job")).sent, [
    "inputs",
    "resume",
    "waits/group%2Fjob/resolve",
  ]);
});

test("send states how and by when input should arrive, and shows what still waits", async (t) => {
  const posts = [];
  let inputDeliveryDeadline = true;
  let session = {
    id: "s1",
    state: "in-turn",
    queuedInputs: 0,
    busyness: {
      inTurnDurationMs: 22 * 60_000,
      queuedByDelivery: { deferred: 2, patient: 1, steer: 0 },
      compactionBlocked: true,
    },
  };
  let receiptOverride = null;
  const run = await cliAgainst(t, ({ req, res, url, body }) => {
    res.setHeader("Content-Type", "application/json");
    const answer = (value) => res.end(JSON.stringify(value));
    if (url.pathname.endsWith("/capabilities"))
      return answer({ inputDeliveryDeadline });
    if (req.method === "GET") return answer(session);
    posts.push(body);
    answer(
      receiptOverride ?? {
        id: "r1",
        kind: "input",
        state: "accepted",
        delivery: "unknown",
      },
    );
  });
  const send = (...args) => run(["send", "s1", "--prompt", "Go", ...args]);
  const prompt = { type: "prompt", text: "Go" };

  const sent = await send("--detach", "--steer-after", "60");
  assert.equal(sent.status, EXIT_SUCCESS, sent.stderr);
  assert.deepEqual(posts.splice(0), [{ ...prompt, steerAfterSeconds: 60 }]);
  const [accepted] = parseJsonl(sent.stdout);
  assert.equal(accepted.delivery, "unknown");
  assert.equal(accepted.state, "in-turn");
  assert.equal(accepted.queued, 3);
  assert.equal(accepted.turnSeconds, 1320);
  assert.equal(accepted.compactionBlocked, true);
  assert.match(sent.stderr, /3 inputs wait behind this turn.*cancel-input s1/);

  const text = await run([
    ...["--text", "send", "s1", "--prompt", "Go"],
    ...["--detach"],
  ]);
  assert.deepEqual(posts.splice(0), [{ ...prompt, delivery: "steer" }]);
  assert.match(
    text.stdout,
    /delivery=unknown .*state=in-turn turn=22m compaction-blocked queued=3\n$/,
  );

  // Explicit deferred queueing warns even when only one input waits behind a running turn.
  session = {
    id: "s1",
    state: "in-turn",
    queuedInputs: 1,
    busyness: {
      inTurnDurationMs: 22 * 60_000,
      queuedByDelivery: { deferred: 1, patient: 0, steer: 0 },
    },
  };
  const deferredOne = await send("--detach", "--delivery", "deferred");
  assert.equal(deferredOne.status, EXIT_SUCCESS, deferredOne.stderr);
  assert.deepEqual(posts.splice(0), [{ ...prompt, delivery: "deferred" }]);
  assert.match(
    deferredOne.stderr,
    /Queued behind an active turn \(turn=22m\).*cancel-input s1 r1.*--delivery steer/,
  );

  // Preserves --server in the warning command for peer targets.
  const peerDeferred = await send(
    "--server",
    "peer1",
    "--detach",
    "--delivery",
    "deferred",
  );
  assert.equal(peerDeferred.status, EXIT_SUCCESS, peerDeferred.stderr);
  posts.splice(0);
  assert.match(peerDeferred.stderr, /ya-v0 --server peer1 cancel-input s1 r1/);

  // Does not suggest cancelling a prompt that was already consumed even if another input is queued.
  receiptOverride = {
    id: "r2",
    kind: "input",
    state: "accepted",
    delivery: "consumed",
    input: { type: "prompt", delivery: "deferred", status: "released" },
  };
  const consumedDeferred = await send("--detach", "--delivery", "deferred");
  assert.equal(consumedDeferred.status, EXIT_SUCCESS, consumedDeferred.stderr);
  posts.splice(0);
  assert.equal(consumedDeferred.stderr, "");
  receiptOverride = null;

  // An older server says less, and must not drop a deadline unsaid.
  session = { id: "s1", state: "idle", queuedInputs: 1 };
  const older = await send("--detach");
  const [record] = parseJsonl(older.stdout);
  assert.deepEqual([record.state, record.queued], ["idle", 1]);
  assert.equal(older.stderr, "");
  posts.length = 0;
  inputDeliveryDeadline = undefined;
  assert.equal(
    (await send("--detach", "--steer-after", "60")).status,
    EXIT_NOT_FOUND_OR_DENIED,
  );
  for (const args of [
    ["--delivery", "direct"],
    ["--delivery", "steer", "--steer-after", "5"],
    ["--steer-after", "0"],
    ["--steer-after", "1.5"],
    ["--new-task", "--steer-after", "5"],
  ])
    assert.equal((await send(...args)).status, EXIT_USAGE, args.join(" "));
  assert.equal(
    (await run(["send", "s1", "--compact", "--delivery", "steer"])).status,
    EXIT_USAGE,
  );
  assert.deepEqual(posts, []);
});

test("roster, sessions and inputs show a growing queue as text", async (t) => {
  const row = { provider: "claude", title: "Fix it" };
  const run = await cliAgainst(t, ({ res, url }) => {
    res.setHeader("Content-Type", "application/json");
    const answer = (value) => res.end(JSON.stringify(value));
    if (url.pathname.endsWith("/capabilities"))
      return answer({ sessionBossFilter: true });
    if (url.pathname.endsWith("/inputs"))
      return answer({
        items: [
          {
            id: "i1",
            type: "prompt",
            delivery: "deferred",
            status: "queued",
            createdAt: "T0",
            deliveryDeadlineAt: "T1",
            text: "Skip\nstep 2",
          },
        ],
      });
    answer({
      items: [
        {
          ...row,
          id: "s1",
          state: "in-turn",
          busyness: {
            inTurnDurationMs: 4_000_000,
            queuedByDelivery: { deferred: 8, patient: 0, steer: 0 },
          },
        },
        { ...row, id: "s2", state: "idle", queuedInputs: 0 },
      ],
    });
  });
  assert.equal(
    (await run(["--text", "roster"])).stdout,
    "s1\tin-turn\tclaude\tFix it\tturn=1h6m queued=8\ns2\tidle\tclaude\tFix it\n",
  );
  assert.equal(
    (await run(["--text", "sessions"])).stdout,
    "s1\tclaude\t-\tFix it\tin-turn turn=1h6m queued=8\ns2\tclaude\t-\tFix it\tidle\n",
  );
  assert.equal(
    (await run(["--text", "inputs", "s1"])).stdout,
    "i1\tprompt\tdeferred\tqueued\tT0\tsteer-at=T1\tSkip step 2\n",
  );
});

test("normalizeApiClient folds review variants into review and leaves invalid tags untouched", () => {
  assert.equal(normalizeApiClient("review"), "review");
  assert.equal(normalizeApiClient("claude-review"), "review");
  assert.equal(normalizeApiClient("neon-reviewer"), "review");
  assert.equal(normalizeApiClient("astra-ask-review"), "review");
  assert.equal(normalizeApiClient("codex_review"), "review");
  assert.equal(normalizeApiClient("subagent"), "subagent");
  assert.equal(normalizeApiClient("htr-listen"), "htr-listen");
  assert.equal(normalizeApiClient("bad name!-review"), "bad name!-review");
  assert.equal(normalizeApiClient(undefined), undefined);
});

test("ya-v0 new refuses temporary --cwd, allows --project, and folds review tags end-to-end", async () => {
  assert.equal(isTemporaryProjectPath("/tmp/scratch-123"), true);
  assert.equal(isTemporaryProjectPath("/home/graehl/ya"), false);

  const refused = await runCliProc(
    ["new", "--cwd", "/tmp/scratch-123", "--prompt", "hi"],
    {
      env: {
        AGENT_YA_V0_SOCKET: "/tmp/nonexistent-ya-v0.sock",
        AGENT_YA_V0_AUTHORIZATION: "Bearer tok",
      },
    },
  );
  assert.equal(refused.status, EXIT_USAGE);
  assert.match(refused.stderr, /temporary_cwd/);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ya-v0-review-fold-"));
  const sockPath = path.join(tmpDir, "ya.sock");
  let capturedBody = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
      : null;
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname.endsWith("/sessions")) {
      capturedBody = body;
      res.statusCode = 202;
      return res.end(
        JSON.stringify({
          id: "rcpt-1",
          kind: "createSession",
          state: "accepted",
          sessionId: "sess-1",
          projectId: body.projectId,
        }),
      );
    }
    if (req.method === "GET" && url.pathname.endsWith("/sessions")) {
      return res.end(
        JSON.stringify({
          items: [
            {
              id: "sess-1",
              provider: "claude",
              apiClient: "review",
              title: "R",
            },
            {
              id: "sess-2",
              provider: "claude",
              apiClient: "subagent",
              title: "S",
            },
          ],
        }),
      );
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found", message: "nope" } }));
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const created = await runCliProc(
      [
        "new",
        "--project",
        "proj-1",
        "--cwd",
        "/tmp/scratch-123",
        "--api-client",
        "claude-review",
        "--detach",
        "--prompt",
        "Review this",
      ],
      {
        env: {
          AGENT_YA_V0_SOCKET: sockPath,
          AGENT_YA_V0_AUTHORIZATION: "Bearer tok",
        },
      },
    );
    assert.equal(created.status, EXIT_SUCCESS, created.stderr);
    assert.equal(capturedBody?.projectId, "proj-1");
    assert.equal(capturedBody?.apiClient, "review");

    const listed = await runCliProc(
      ["sessions", "--api-client", "neon-reviewer", "--text"],
      {
        env: {
          AGENT_YA_V0_SOCKET: sockPath,
          AGENT_YA_V0_AUTHORIZATION: "Bearer tok",
        },
      },
    );
    assert.equal(listed.status, EXIT_SUCCESS, listed.stderr);
    assert.match(listed.stdout, /sess-1\tclaude\treview\tR/);
    assert.doesNotMatch(listed.stdout, /sess-2/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
