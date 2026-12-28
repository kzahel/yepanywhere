/**
 * Fictional workspace for the marketing screenshots: three Git repositories
 * with real history and uncommitted changes, and provider-native transcripts
 * for Claude Code, Codex and Antigravity that reference them.
 *
 * Everything here is invented. Names, handles and paths must stay fictional
 * (plan 202 constraints): no maintainer names, private hosts, real workspace
 * paths or account identifiers.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PROJECT_BOSS_NEWS_TEXT,
  wrapProjectBossNote,
} from "@yep-anywhere/shared";
import { loadSqliteDriver } from "../../server/src/storage/sqlite.js";

export const FICTIONAL_AUTHOR = {
  name: "alex-dev",
  email: "alex-dev@example.com",
};

export interface MarketingWorkspace {
  /** Fictional repositories keyed by name. */
  repos: Record<RepoName, string>;
  sessions: typeof SESSIONS;
}

export type RepoName = "acme-api" | "northstar-web" | "mobile-kit";

/** Stable ids so captures address sessions directly. */
export const SESSIONS = {
  rateLimit: {
    id: "3f1c2a90-5b7e-4c1d-9a2e-0d4b8c6e1f01",
    repo: "acme-api",
    provider: "claude",
    title: "Add rate limiting to POST /v1/orders",
  },
  webhookFlake: {
    id: "8a2d4e61-0c3b-4f7a-b5d9-6e1f2a3b4c02",
    repo: "acme-api",
    provider: "claude",
    title: "Fix flaky webhook retry test",
  },
  nodeUpgrade: {
    id: "c47e9b12-6d5a-4e8f-9c0b-1a2b3c4d5e03",
    repo: "acme-api",
    provider: "claude",
    title: "Upgrade to Node 24 and refresh the lockfile",
  },
  settingsForms: {
    id: "019a7c21-4e5f-7a6b-8c9d-0e1f2a3b4c04",
    repo: "northstar-web",
    provider: "codex",
    title: "Migrate settings page to the new form components",
  },
  dashboardPerf: {
    id: "019a7c35-9b8a-7c6d-5e4f-3a2b1c0d9e05",
    repo: "northstar-web",
    provider: "codex",
    title: "Investigate slow dashboard render",
  },
  checkoutSmoke: {
    id: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d06",
    repo: "northstar-web",
    provider: "claude",
    title: "Write a Playwright smoke test for checkout",
  },
  imageCache: {
    id: "a7b8c9d0-1e2f-4a3b-8c4d-5e6f7a8b9c07",
    repo: "mobile-kit",
    provider: "antigravity",
    title: "Add an offline cache for the image loader",
  },
  releaseChecklist: {
    id: "b8c9d0e1-2f3a-4b4c-9d5e-6f7a8b9cad08",
    repo: "mobile-kit",
    provider: "antigravity",
    title: "Document the release checklist",
  },
  supervisor: {
    id: "d4e5f6a7-1b2c-4d3e-8f4a-5b6c7d8e9f09",
    repo: "acme-api",
    provider: "antigravity",
    title: "Ship order exports end to end",
  },
  exportApi: {
    id: "e5f6a7b8-2c3d-4e4f-9a5b-6c7d8e9fa010",
    repo: "acme-api",
    provider: "claude",
    title: "Add the CSV export endpoint",
  },
  exportDialog: {
    id: "019a7c48-5d6e-7f80-9a1b-2c3d4e5f6011",
    repo: "northstar-web",
    provider: "codex",
    title: "Build the export dialog",
  },
  exportReview: {
    id: "019a7c4b-6e7f-7081-8b2c-3d4e5f607112",
    repo: "acme-api",
    provider: "codex",
    title: "Review the export query plan",
  },
} as const;

/** The sessions the supervisor started, in the order it started them. */
export const BOSS_WORKERS = [
  "exportApi",
  "exportDialog",
  "exportReview",
] as const satisfies readonly (keyof typeof SESSIONS)[];

/** What each session is for, saved as ordinary session labels. */
export const SESSION_LABELS: Partial<Record<keyof typeof SESSIONS, string[]>> =
  {
    supervisor: ["supervisor"],
    exportApi: ["implementor"],
    exportDialog: ["implementor"],
    exportReview: ["reviewer"],
  };

// ---------------------------------------------------------------------------
// Git repositories
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[], date?: Date): void {
  const when = (date ?? new Date()).toISOString();
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(cwd, ".git", "fixture-global-config"),
      GIT_AUTHOR_NAME: FICTIONAL_AUTHOR.name,
      GIT_AUTHOR_EMAIL: FICTIONAL_AUTHOR.email,
      GIT_COMMITTER_NAME: FICTIONAL_AUTHOR.name,
      GIT_COMMITTER_EMAIL: FICTIONAL_AUTHOR.email,
      GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_DATE: when,
    },
  });
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function commit(
  repo: string,
  files: Record<string, string>,
  message: string,
  date: Date,
): void {
  writeFiles(repo, files);
  git(repo, ["add", "-A"], date);
  git(repo, ["commit", "-q", "-m", message], date);
}

const ACME_ORDERS_V1 = `import { Router } from "express";
import { z } from "zod";
import { db } from "../lib/db";
import { requireApiKey } from "../middleware/auth";

export const orders = Router();

const CreateOrder = z.object({
  sku: z.string().min(1),
  quantity: z.number().int().positive(),
  shippingAddressId: z.string().uuid(),
});

orders.get("/v1/orders/:id", requireApiKey, async (req, res) => {
  const order = await db.orders.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  res.json(order);
});

orders.post("/v1/orders", requireApiKey, async (req, res) => {
  const parsed = CreateOrder.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_request" });
  }

  const order = await db.orders.create({
    ...parsed.data,
    customerId: req.apiKey.customerId,
  });
  res.status(201).json(order);
});
`;

const ACME_ORDERS_V2 = `import { Router } from "express";
import { z } from "zod";
import { db } from "../lib/db";
import { requireApiKey } from "../middleware/auth";
import { rateLimit } from "../middleware/rateLimit";
import { config } from "../config";

export const orders = Router();

const createOrderLimit = rateLimit({
  bucket: "orders:create",
  limit: config.rateLimits.createOrder,
  windowMs: 60_000,
});

const CreateOrder = z.object({
  sku: z.string().min(1),
  quantity: z.number().int().positive(),
  shippingAddressId: z.string().uuid(),
});

orders.get("/v1/orders/:id", requireApiKey, async (req, res) => {
  const order = await db.orders.findById(req.params.id);
  if (!order) return res.status(404).json({ error: "not_found" });
  res.json(order);
});

orders.post(
  "/v1/orders",
  requireApiKey,
  createOrderLimit,
  async (req, res) => {
    const parsed = CreateOrder.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: "invalid_request", issues: parsed.error.issues });
    }

    const order = await db.orders.create({
      ...parsed.data,
      customerId: req.apiKey.customerId,
    });
    res.status(201).json(order);
  },
);
`;

const ACME_RATE_LIMIT = `import type { RequestHandler } from "express";
import { redis } from "../lib/redis";

export interface RateLimitOptions {
  /** Redis key prefix for this limiter. */
  bucket: string;
  /** Requests allowed per window, per API key. */
  limit: number;
  windowMs: number;
}

/** Sliding-window limiter backed by a Redis sorted set per API key. */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  return async (req, res, next) => {
    const key = \`ratelimit:\${options.bucket}:\${req.apiKey.id}\`;
    const now = Date.now();
    const windowStart = now - options.windowMs;

    const [, , count] = await redis
      .multi()
      .zremrangebyscore(key, 0, windowStart)
      .zadd(key, now, \`\${now}:\${Math.random()}\`)
      .zcard(key)
      .pexpire(key, options.windowMs)
      .exec();

    const used = Number(count?.[1] ?? 0);
    res.setHeader("RateLimit-Limit", options.limit);
    res.setHeader("RateLimit-Remaining", Math.max(0, options.limit - used));

    if (used > options.limit) {
      const retryAfter = Math.ceil(options.windowMs / 1000);
      res.setHeader("Retry-After", retryAfter);
      return res.status(429).json({ error: "rate_limited", retryAfter });
    }
    next();
  };
}
`;

const ACME_RATE_LIMIT_TEST = `import { describe, expect, it, beforeEach } from "vitest";
import request from "supertest";
import { app } from "../src/server";
import { redis } from "../src/lib/redis";

const order = {
  sku: "TSHIRT-M",
  quantity: 1,
  shippingAddressId: "9b2f3c1e-7d4a-4e8b-a5f6-0c1d2e3f4a5b",
};

describe("POST /v1/orders rate limit", () => {
  beforeEach(() => redis.flushdb());

  it("allows requests under the limit", async () => {
    const res = await request(app)
      .post("/v1/orders")
      .set("Authorization", "Bearer test_key")
      .send(order);
    expect(res.status).toBe(201);
    expect(res.headers["ratelimit-remaining"]).toBe("59");
  });

  it("returns 429 with Retry-After once the limit is reached", async () => {
    for (let i = 0; i < 60; i++) {
      await request(app)
        .post("/v1/orders")
        .set("Authorization", "Bearer test_key")
        .send(order);
    }
    const res = await request(app)
      .post("/v1/orders")
      .set("Authorization", "Bearer test_key")
      .send(order);
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("60");
  });
});
`;

const ACME_CONFIG_V1 = `export const config = {
  port: Number(process.env.PORT ?? 8080),
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
};
`;

const ACME_CONFIG_V2 = `export const config = {
  port: Number(process.env.PORT ?? 8080),
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  rateLimits: {
    /** POST /v1/orders, per API key per minute. */
    createOrder: Number(process.env.RATE_LIMIT_CREATE_ORDER ?? 60),
  },
};
`;

const ACME_WEBHOOK_TEST = `import { describe, expect, it, vi } from "vitest";
import { retryWebhook } from "../src/webhooks/retry";

describe("retryWebhook", () => {
  it("retries with exponential backoff", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ status: 200 });

    const result = retryWebhook(send, { attempts: 3, baseDelayMs: 200 });
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(send).toHaveBeenCalledTimes(2);
    await expect(result).resolves.toEqual({ status: 200 });
  });
});
`;

const ACME_BACKOFF = `/** Delay before retry \`attempt\`, with jitter. */
export function backoff(
  attempt: number,
): number {
  const jitter = Math.random();
  return 200 * 2 ** attempt + jitter * 100;
}
`;

const ACME_REDIS = `import Redis from "ioredis";
import { config } from "../config";

export const redis = new Redis(config.redisUrl, { lazyConnect: true });
`;

function createAcmeApi(repo: string, base: number): void {
  const day = 86_400_000;
  git(repo, ["init", "-q", "-b", "main"], new Date(base - 30 * day));
  commit(
    repo,
    {
      "package.json": `${JSON.stringify(
        {
          name: "acme-api",
          version: "2.4.0",
          private: true,
          type: "module",
          scripts: { dev: "tsx watch src/server.ts", test: "vitest run" },
        },
        null,
        2,
      )}\n`,
      "README.md":
        "# acme-api\n\nOrders and fulfillment API for the Acme storefront.\n",
      "src/config.ts": ACME_CONFIG_V1,
      "src/lib/redis.ts": ACME_REDIS,
      "src/lib/backoff.ts": ACME_BACKOFF,
      "src/routes/orders.ts": ACME_ORDERS_V1,
      "test/retry.test.ts": ACME_WEBHOOK_TEST,
    },
    "Initial orders API",
    new Date(base - 30 * day),
  );
  commit(
    repo,
    {
      "src/lib/db.ts":
        'export { db } from "./postgres";\nexport type { Order } from "./postgres";\n',
    },
    "Extract database access layer",
    new Date(base - 9 * day),
  );
  // Uncommitted work from the rate-limit session: one staged new file and
  // unstaged edits, so Source Control shows both groups.
  writeFiles(repo, { "src/middleware/rateLimit.ts": ACME_RATE_LIMIT });
  git(repo, ["add", "src/middleware/rateLimit.ts"]);
  writeFiles(repo, {
    "src/routes/orders.ts": ACME_ORDERS_V2,
    "src/config.ts": ACME_CONFIG_V2,
    "test/rateLimit.test.ts": ACME_RATE_LIMIT_TEST,
  });
}

const NORTHSTAR_FORM_V1 = `import { useState } from "react";
import { savePreferences, type Preferences } from "../api/preferences";

export function SettingsForm({ initial }: { initial: Preferences }) {
  const [displayName, setDisplayName] = useState(initial.displayName);
  const [weeklyDigest, setWeeklyDigest] = useState(initial.weeklyDigest);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void savePreferences({ displayName, weeklyDigest });
      }}
    >
      <label>
        Display name
        <input
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={weeklyDigest}
          onChange={(event) => setWeeklyDigest(event.target.checked)}
        />
        Weekly digest email
      </label>
      <button type="submit">Save</button>
    </form>
  );
}
`;

const NORTHSTAR_FORM_V2 = `import { Form, SubmitButton, Switch, TextField } from "@northstar/forms";
import { savePreferences, type Preferences } from "../api/preferences";

export function SettingsForm({ initial }: { initial: Preferences }) {
  return (
    <Form defaultValues={initial} onSubmit={savePreferences}>
      <TextField name="displayName" label="Display name" required />
      <Switch
        name="weeklyDigest"
        label="Weekly digest email"
        description="A Monday summary of activity in your workspaces."
      />
      <SubmitButton>Save changes</SubmitButton>
    </Form>
  );
}
`;

function createNorthstarWeb(repo: string, base: number): void {
  const day = 86_400_000;
  git(repo, ["init", "-q", "-b", "main"], new Date(base - 60 * day));
  commit(
    repo,
    {
      "package.json": `${JSON.stringify(
        {
          name: "northstar-web",
          version: "1.18.2",
          private: true,
          scripts: { dev: "vite", test: "vitest run", e2e: "playwright test" },
        },
        null,
        2,
      )}\n`,
      "README.md": "# northstar-web\n\nCustomer dashboard for Northstar.\n",
      "src/settings/SettingsForm.tsx": NORTHSTAR_FORM_V1,
    },
    "Settings page",
    new Date(base - 60 * day),
  );
  writeFiles(repo, { "src/settings/SettingsForm.tsx": NORTHSTAR_FORM_V2 });
}

const MOBILE_CACHE_V1 = `import { fetchBlob } from "./http";

export async function loadImage(
  url: string,
): Promise<Blob> {
  return fetchBlob(url);
}
`;

const MOBILE_CACHE_V2 = `import { fetchBlob } from "./http";
import { openCache } from "./storage";

const cache = openCache("images", {
  maxEntries: 200,
});

export async function loadImage(
  url: string,
): Promise<Blob> {
  const hit = await cache.get(url);
  if (hit && !navigator.onLine) {
    return hit;
  }
  try {
    const blob = await fetchBlob(url);
    await cache.put(url, blob);
    return blob;
  } catch (error) {
    if (hit) return hit;
    throw error;
  }
}
`;

function createMobileKit(repo: string, base: number): void {
  const day = 86_400_000;
  git(repo, ["init", "-q", "-b", "main"], new Date(base - 45 * day));
  commit(
    repo,
    {
      "package.json": `${JSON.stringify(
        { name: "mobile-kit", version: "0.9.0", private: true },
        null,
        2,
      )}\n`,
      "README.md": "# mobile-kit\n\nShared React Native building blocks.\n",
      "src/image/loadImage.ts": MOBILE_CACHE_V1,
    },
    "Image loader",
    new Date(base - 45 * day),
  );
  writeFiles(repo, { "src/image/loadImage.ts": MOBILE_CACHE_V2 });
}

// ---------------------------------------------------------------------------
// Claude Code transcripts
// ---------------------------------------------------------------------------

export const CLAUDE_MODEL = "claude-opus-5-6";

const CHECKOUT_SPEC = `import { expect, test } from "@playwright/test";

test("checkout with a test card", async ({ page }) => {
  await page.goto("/cart");
  await page.getByRole("button", { name: "Checkout" }).click();
  await page.getByLabel("Card number").fill("4242 4242 4242 4242");
  await page.getByRole("button", { name: "Pay" }).click();
  await expect(page.getByText("Order confirmed")).toBeVisible();
});
`;

export interface ClaudeTurn {
  user: string;
  steps: ClaudeStep[];
}

type ClaudeStep =
  | { text: string }
  | { thinking: string }
  | {
      tool: string;
      input: Record<string, unknown>;
      result?: string;
      toolUseResult?: Record<string, unknown>;
      /** Omit the result: the call is waiting for approval. */
      pending?: boolean;
    };

function numbered(content: string): string {
  return content
    .trimEnd()
    .split("\n")
    .map((line, index) => `${String(index + 1).padStart(6)}→${line}`)
    .join("\n");
}

export function writeClaudeSession(
  claudeDir: string,
  cwd: string,
  sessionId: string,
  turns: ClaudeTurn[],
  start: number,
  stepMs = 9_000,
): number {
  const rows: Record<string, unknown>[] = [];
  let parent: string | null = null;
  let clock = start;
  let counter = 0;
  const uuid = () =>
    `${sessionId.slice(0, 8)}-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
  const common = () => ({
    sessionId,
    cwd,
    version: "2.1.330",
    gitBranch: "main",
    userType: "external",
    isSidechain: false,
    timestamp: new Date(clock).toISOString(),
  });
  for (const turn of turns) {
    const userId = uuid();
    rows.push({
      ...common(),
      type: "user",
      uuid: userId,
      parentUuid: parent,
      message: { role: "user", content: turn.user },
    });
    parent = userId;
    for (const step of turn.steps) {
      clock += stepMs;
      const id = uuid();
      if ("text" in step || "thinking" in step) {
        rows.push({
          ...common(),
          type: "assistant",
          uuid: id,
          parentUuid: parent,
          message: {
            id: `msg_${id.replace(/-/g, "")}`,
            role: "assistant",
            model: CLAUDE_MODEL,
            type: "message",
            content: [
              "text" in step
                ? { type: "text", text: step.text }
                : { type: "thinking", thinking: step.thinking, signature: "" },
            ],
            stop_reason: null,
            usage: { input_tokens: 4, output_tokens: 120 },
          },
        });
        parent = id;
        continue;
      }
      const toolUseId = `toolu_${sessionId.slice(0, 8)}${String(counter).padStart(6, "0")}`;
      rows.push({
        ...common(),
        type: "assistant",
        uuid: id,
        parentUuid: parent,
        message: {
          id: `msg_${id.replace(/-/g, "")}`,
          role: "assistant",
          model: CLAUDE_MODEL,
          type: "message",
          content: [
            {
              type: "tool_use",
              id: toolUseId,
              name: step.tool,
              input: step.input,
            },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 4, output_tokens: 80 },
        },
      });
      parent = id;
      if (step.pending) continue;
      clock += 2_000;
      const resultId = uuid();
      rows.push({
        ...common(),
        type: "user",
        uuid: resultId,
        parentUuid: parent,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolUseId,
              content: step.result ?? "",
            },
          ],
        },
        ...(step.toolUseResult ? { toolUseResult: step.toolUseResult } : {}),
      });
      parent = resultId;
    }
    clock += 60_000;
  }
  const dir = join(claudeDir, cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const last = new Date(clock - 60_000);
  utimesSync(file, last, last);
  return clock;
}

/** An Edit call with the result Claude Code records, including its patch. */
export function edit(filePath: string, oldString: string, newString: string) {
  const before = oldString.split("\n");
  const after = newString.split("\n");
  let head = 0;
  while (head < before.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  const lines = [
    ...before.slice(0, head).map((line) => ` ${line}`),
    ...before.slice(head, before.length - tail).map((line) => `-${line}`),
    ...after.slice(head, after.length - tail).map((line) => `+${line}`),
    ...before.slice(before.length - tail).map((line) => ` ${line}`),
  ];
  return {
    tool: "Edit",
    input: {
      file_path: filePath,
      old_string: oldString,
      new_string: newString,
    },
    result: `The file ${filePath} has been updated successfully.`,
    toolUseResult: {
      filePath,
      oldString,
      newString,
      originalFile: oldString,
      structuredPatch: [
        {
          oldStart: 1,
          oldLines: before.length,
          newStart: 1,
          newLines: after.length,
          lines,
        },
      ],
      userModified: false,
      replaceAll: false,
    },
  };
}

export function bashResult(stdout: string) {
  return {
    result: stdout,
    toolUseResult: { stdout, stderr: "", interrupted: false, isImage: false },
  };
}

export function readResult(filePath: string, content: string) {
  return {
    result: numbered(content),
    toolUseResult: {
      type: "text",
      file: {
        filePath,
        content,
        numLines: content.trimEnd().split("\n").length,
        startLine: 1,
        totalLines: content.trimEnd().split("\n").length,
      },
    },
  };
}

const RATE_LIMIT_SUMMARY = `Rate limiting is live on \`POST /v1/orders\`.

**What changed**
- \`src/middleware/rateLimit.ts\` — sliding-window limiter on a Redis sorted set, keyed per API key.
- \`src/routes/orders.ts\` — applies the limiter and returns \`429\` with a \`Retry-After\` header.
- \`src/config.ts\` — \`RATE_LIMIT_CREATE_ORDER\` (default **60/min**).
- \`test/rateLimit.test.ts\` — covers the limit, the 429 response and its headers.

| Check | Result |
| --- | --- |
| \`vitest run\` | 14 passed |
| \`tsc --noEmit\` | clean |

Want me to put the same limiter on \`PATCH /v1/orders/:id\`?`;

function seedClaude(
  claudeDir: string,
  repos: Record<RepoName, string>,
  now: number,
): void {
  const acme = repos["acme-api"];
  const minute = 60_000;
  writeClaudeSession(
    claudeDir,
    acme,
    SESSIONS.rateLimit.id,
    [
      {
        user: "Add per-client rate limiting to POST /v1/orders. Use the existing Redis client, return 429 with a Retry-After header, and cover it with tests.",
        steps: [
          {
            text: "I'll start with the current route and the Redis helper.",
          },
          {
            tool: "Read",
            input: { file_path: join(acme, "src/routes/orders.ts") },
            ...readResult(join(acme, "src/routes/orders.ts"), ACME_ORDERS_V1),
          },
          {
            tool: "Read",
            input: { file_path: join(acme, "src/lib/redis.ts") },
            ...readResult(join(acme, "src/lib/redis.ts"), ACME_REDIS),
          },
          {
            text: "There's no limiter yet. I'll add a sliding-window middleware backed by a Redis sorted set so bursts are counted precisely, then wire it into the create route.",
          },
          {
            tool: "Write",
            input: {
              file_path: join(acme, "src/middleware/rateLimit.ts"),
              content: ACME_RATE_LIMIT,
            },
            result: `File created successfully at: ${join(acme, "src/middleware/rateLimit.ts")}`,
          },
          edit(
            join(acme, "src/routes/orders.ts"),
            `import { requireApiKey } from "../middleware/auth";

export const orders = Router();
`,
            `import { requireApiKey } from "../middleware/auth";
import { rateLimit } from "../middleware/rateLimit";
import { config } from "../config";

export const orders = Router();

const createOrderLimit = rateLimit({
  bucket: "orders:create",
  limit: config.rateLimits.createOrder,
  windowMs: 60_000,
});
`,
          ),
          {
            tool: "Write",
            input: {
              file_path: join(acme, "test/rateLimit.test.ts"),
              content: ACME_RATE_LIMIT_TEST,
            },
            result: `File created successfully at: ${join(acme, "test/rateLimit.test.ts")}`,
          },
          {
            tool: "Bash",
            input: { command: "pnpm vitest run" },
            ...bashResult(
              [
                " ✓ test/orders.test.ts (8 tests) 412ms",
                " ✓ test/retry.test.ts (4 tests) 96ms",
                " ✓ test/rateLimit.test.ts (2 tests) 1.31s",
                "",
                " Test Files  3 passed (3)",
                "      Tests  14 passed (14)",
                "   Duration  2.84s",
              ].join("\n"),
            ),
          },
          {
            tool: "Bash",
            input: { command: "pnpm tsc --noEmit" },
            ...bashResult(""),
          },
          { text: RATE_LIMIT_SUMMARY },
        ],
      },
    ],
    now - 34 * minute,
    7_000,
  );

  writeClaudeSession(
    claudeDir,
    acme,
    SESSIONS.webhookFlake.id,
    [
      {
        user: "The webhook retry test is flaky in CI. Find out why and fix it.",
        steps: [
          {
            tool: "Read",
            input: { file_path: join(acme, "test/retry.test.ts") },
            ...readResult(join(acme, "test/retry.test.ts"), ACME_WEBHOOK_TEST),
          },
          {
            tool: "Read",
            input: { file_path: join(acme, "src/lib/backoff.ts") },
            ...readResult(join(acme, "src/lib/backoff.ts"), ACME_BACKOFF),
          },
          {
            text: "Found it: `backoff()` adds up to 100 ms of random jitter, so the test's fixed 250 ms wait sometimes ends before the retry. I'll inject the random source so the test can pin it.",
          },
          {
            tool: "Edit",
            pending: true,
            input: {
              file_path: join(acme, "src/lib/backoff.ts"),
              old_string: `  attempt: number,
): number {
  const jitter = Math.random();`,
              new_string: `  attempt: number,
  random = Math.random,
): number {
  const jitter = random();`,
            },
          },
        ],
      },
    ],
    now - 3 * minute,
    8_000,
  );

  writeClaudeSession(
    claudeDir,
    acme,
    SESSIONS.nodeUpgrade.id,
    [
      {
        user: "Upgrade the project to Node 24, refresh the lockfile, and make sure the tests still pass.",
        steps: [
          edit(
            join(acme, "package.json"),
            `  "private": true,\n`,
            `  "private": true,\n  "engines": { "node": ">=24" },\n`,
          ),
          {
            tool: "Bash",
            input: { command: "pnpm install" },
            ...bashResult(
              [
                "Lockfile is up to date, resolution step is skipped",
                "Packages: +412",
                "Progress: resolved 412, reused 409, downloaded 3, added 412, done",
                "",
                "Done in 6.2s using pnpm v10.24.0",
              ].join("\n"),
            ),
          },
          {
            text: "Dependencies reinstalled cleanly on Node 24. Running the suite next.",
          },
          {
            tool: "Bash",
            pending: true,
            input: { command: "pnpm test" },
          },
        ],
      },
    ],
    now - 6 * minute,
    10_000,
  );

  writeClaudeSession(
    claudeDir,
    acme,
    SESSIONS.exportApi.id,
    [
      {
        user: "Add GET /v1/orders/export. Stream CSV with a cursor so large accounts never load into memory, and cover it with tests.",
        steps: [
          {
            tool: "Read",
            input: { file_path: join(acme, "src/routes/orders.ts") },
            ...readResult(join(acme, "src/routes/orders.ts"), ACME_ORDERS_V2),
          },
          {
            text: "The route file already has the auth and rate-limit middleware I need. I'll stream rows from a cursor and write the CSV header first.",
          },
        ],
      },
    ],
    now - 4 * minute,
    8_000,
  );

  const northstar = repos["northstar-web"];
  writeClaudeSession(
    claudeDir,
    northstar,
    SESSIONS.checkoutSmoke.id,
    [
      {
        user: "Add a Playwright smoke test for checkout with a test card.",
        steps: [
          {
            tool: "Glob",
            input: { pattern: "e2e/**/*.spec.ts" },
            result: "e2e/login.spec.ts\ne2e/search.spec.ts",
            toolUseResult: {
              filenames: ["e2e/login.spec.ts", "e2e/search.spec.ts"],
              numFiles: 2,
              durationMs: 12,
              truncated: false,
            },
          },
          {
            tool: "Write",
            input: {
              file_path: join(northstar, "e2e/checkout.spec.ts"),
              content: CHECKOUT_SPEC,
            },
            result: `File created successfully at: ${join(northstar, "e2e/checkout.spec.ts")}`,
          },
          {
            tool: "Bash",
            input: { command: "pnpm e2e checkout" },
            ...bashResult(
              "Running 1 test using 1 worker\n  ✓  1 e2e/checkout.spec.ts (3.2s)\n\n  1 passed (4.1s)",
            ),
          },
          {
            text: "Added **`e2e/checkout.spec.ts`**. It fills the cart, pays with the Stripe test card and waits for the confirmation page.\n\n- Passes locally in **4.1 s**\n- Runs in the existing `e2e` CI job, no config changes",
          },
        ],
      },
    ],
    now - 26 * 60 * minute,
  );
}

// ---------------------------------------------------------------------------
// Codex transcripts
// ---------------------------------------------------------------------------

export const CODEX_MODEL = "gpt-6.2-sol";

type CodexStep =
  | { user: string }
  | { reasoning: string }
  | { say: string; final?: boolean }
  | { shell: string; output: string; exitCode?: number }
  | { patch: string };

function writeCodexSession(
  codexDir: string,
  cwd: string,
  sessionId: string,
  steps: CodexStep[],
  start: number,
  stepMs = 6_000,
): void {
  let clock = start;
  let call = 0;
  const rows: Record<string, unknown>[] = [];
  const at = () => new Date(clock).toISOString();
  rows.push({
    timestamp: at(),
    type: "session_meta",
    payload: {
      id: sessionId,
      timestamp: at(),
      cwd,
      originator: "codex_cli_rs",
      cli_version: "0.140.0",
      model_provider: "openai",
    },
  });
  let turn = 0;
  for (const step of steps) {
    clock += stepMs;
    if ("user" in step) {
      turn++;
      rows.push({
        timestamp: at(),
        type: "turn_context",
        payload: {
          turn_id: `${sessionId}-turn-${turn}`,
          cwd,
          approval_policy: "on-request",
          sandbox_policy: { type: "workspace-write" },
          model: CODEX_MODEL,
          effort: "medium",
          summary: "auto",
        },
      });
      rows.push({
        timestamp: at(),
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: step.user }],
        },
      });
      rows.push({
        timestamp: at(),
        type: "event_msg",
        payload: { type: "user_message", message: step.user, images: [] },
      });
    } else if ("reasoning" in step) {
      rows.push({
        timestamp: at(),
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: step.reasoning }],
          content: null,
          encrypted_content: null,
        },
      });
    } else if ("say" in step) {
      rows.push({
        timestamp: at(),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: step.say }],
          ...(step.final ? { phase: "final_answer" } : { phase: "commentary" }),
        },
      });
      rows.push({
        timestamp: at(),
        type: "event_msg",
        payload: { type: "agent_message", message: step.say },
      });
    } else if ("shell" in step) {
      const callId = `call_${sessionId.slice(-6)}${++call}`;
      rows.push({
        timestamp: at(),
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: step.shell, workdir: cwd }),
          call_id: callId,
        },
      });
      clock += 1_500;
      rows.push({
        timestamp: at(),
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: callId,
          output: `Chunk ID: ${callId.slice(-6)}\nWall time: 1.4 seconds\nProcess exited with code ${step.exitCode ?? 0}\nOriginal token count: ${Math.ceil(step.output.length / 4)}\nOutput:\n${step.output}\n`,
        },
      });
    } else {
      const callId = `call_${sessionId.slice(-6)}${++call}`;
      rows.push({
        timestamp: at(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          status: "completed",
          call_id: callId,
          name: "apply_patch",
          input: step.patch,
        },
      });
      clock += 500;
      rows.push({
        timestamp: at(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: callId,
          output: JSON.stringify({
            output:
              "Success. Updated the following files:\nM src/settings/SettingsForm.tsx\n",
            metadata: { exit_code: 0, duration_seconds: 0.1 },
          }),
        },
      });
    }
  }
  const date = new Date(start);
  const dir = join(
    codexDir,
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  );
  mkdirSync(dir, { recursive: true });
  const stamp = date.toISOString().slice(0, 19).replace(/:/g, "-");
  const file = join(dir, `rollout-${stamp}-${sessionId}.jsonl`);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  utimesSync(file, new Date(clock), new Date(clock));
}

const SETTINGS_PATCH = `*** Begin Patch
*** Update File: src/settings/SettingsForm.tsx
@@
-import { useState } from "react";
+import { Form, SubmitButton, Switch, TextField } from "@northstar/forms";
 import { savePreferences, type Preferences } from "../api/preferences";

 export function SettingsForm({ initial }: { initial: Preferences }) {
-  const [displayName, setDisplayName] = useState(initial.displayName);
-  const [weeklyDigest, setWeeklyDigest] = useState(initial.weeklyDigest);
-
   return (
-    <form
-      onSubmit={(event) => {
-        event.preventDefault();
-        void savePreferences({ displayName, weeklyDigest });
-      }}
-    >
+    <Form defaultValues={initial} onSubmit={savePreferences}>
+      <TextField name="displayName" label="Display name" required />
+      <Switch
+        name="weeklyDigest"
+        label="Weekly digest email"
+        description="A Monday summary of activity in your workspaces."
+      />
+      <SubmitButton>Save changes</SubmitButton>
+    </Form>
*** End Patch`;

const SETTINGS_SUMMARY = `The settings page now uses \`@northstar/forms\`.

**Files changed**
- \`src/settings/SettingsForm.tsx\` — hand-rolled \`useState\` fields replaced by \`TextField\`, \`Switch\` and \`SubmitButton\`.

Validation, dirty state and the saving spinner now come from the shared form:

\`\`\`tsx
<Form onSubmit={save}>
  <TextField name="name" />
  <Switch name="digest" />
</Form>
\`\`\`

\`pnpm test settings\` passes (**9 tests**) and lint is clean.`;

function seedCodex(
  codexDir: string,
  repos: Record<RepoName, string>,
  now: number,
): void {
  const northstar = repos["northstar-web"];
  const minute = 60_000;
  writeCodexSession(
    codexDir,
    northstar,
    SESSIONS.settingsForms.id,
    [
      {
        user: "Migrate the settings page to the new @northstar/forms components. Keep the same fields and behavior.",
      },
      { reasoning: "**Locating the settings form and its tests**" },
      {
        shell: 'rg -n "SettingsForm" src',
        output:
          'src/settings/SettingsForm.tsx:4:export function SettingsForm({ initial }: { initial: Preferences }) {\nsrc/settings/SettingsPage.tsx:12:      <SettingsForm initial={preferences} />\nsrc/settings/SettingsForm.test.tsx:8:describe("SettingsForm", () => {',
      },
      {
        say: "The form manages each field with `useState`. I'll swap in the shared `Form`, `TextField` and `Switch` so validation and submit state come from the library.",
      },
      { patch: SETTINGS_PATCH },
      {
        shell: "pnpm test settings",
        output:
          " ✓ src/settings/SettingsForm.test.tsx (9 tests) 284ms\n\n Test Files  1 passed (1)\n      Tests  9 passed (9)",
      },
      {
        shell: "pnpm lint",
        output: "Checked 214 files in 1.1s. No fixes applied.",
      },
      { say: SETTINGS_SUMMARY, final: true },
    ],
    now - 52 * minute,
  );

  writeCodexSession(
    codexDir,
    northstar,
    SESSIONS.dashboardPerf.id,
    [
      {
        user: "The dashboard takes almost two seconds to render with 500 projects. Profile it and propose a fix.",
      },
      { reasoning: "**Profiling the dashboard render path**" },
      {
        shell: "pnpm vitest bench src/dashboard",
        output:
          " ✓ src/dashboard/ProjectGrid.bench.ts\n   name                 hz     mean\n   render 500 rows    0.54  1,842ms",
      },
      {
        say: "`ProjectGrid` re-sorts and re-filters every project on each render. I'm memoizing the derived list and virtualizing the grid next.",
      },
    ],
    now - 2 * minute,
    4_000,
  );

  writeCodexSession(
    codexDir,
    northstar,
    SESSIONS.exportDialog.id,
    [
      {
        user: "Build the order export dialog: date range, CSV download and a progress state. It calls GET /v1/orders/export.",
      },
      { reasoning: "**Finding the existing dialog and form components**" },
      {
        shell: 'rg -n "Dialog" src/components --files-with-matches',
        output: "src/components/Dialog.tsx\nsrc/components/ConfirmDialog.tsx",
      },
      {
        say: "I'll build it on the shared `Dialog` and `@northstar/forms`, then stream the download so the progress bar is real.",
      },
    ],
    now - 3.5 * minute,
    5_000,
  );

  writeCodexSession(
    codexDir,
    repos["acme-api"],
    SESSIONS.exportReview.id,
    [
      {
        user: "Review the query plan for the order export. Check the index, the cursor and memory use on a large account.",
      },
      {
        shell: "psql -f explain-export.sql",
        output:
          "Index Scan using orders_customer_created_idx on orders\n  Index Cond: (customer_id = $1)\nExecution Time: 41.8 ms",
      },
      {
        say: "The export uses `orders_customer_created_idx`, reads through a cursor in batches of 500, and stays under **40 MB** on the largest account. No changes needed.",
        final: true,
      },
    ],
    now - 5 * minute,
    6_000,
  );
}

// ---------------------------------------------------------------------------
// Antigravity transcripts
// ---------------------------------------------------------------------------

export const ANTIGRAVITY_MODEL = "gemini-4-neon";
const STEP_TYPES = { USER_INPUT: 14, PLANNER_RESPONSE: 15, GENERIC: 132 };

type AntigravityStep =
  | { user: string }
  | { reply: string }
  | {
      thinking: string;
      calls: { name: string; args: Record<string, unknown>; output: string }[];
    };

function writeAntigravitySession(
  store: string,
  id: string,
  steps: AntigravityStep[],
  start: number,
): number {
  const logs = join(store, "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const records: string[] = [];
  const types: Array<[number, number]> = [];
  let step = 0;
  let clock = start;
  const at = () => new Date(clock).toISOString().replace(/\.\d{3}Z$/, "Z");
  const emit = (record: Record<string, unknown>, type: number) => {
    records.push(JSON.stringify(record));
    types.push([step, type]);
    step++;
    clock += 5_000;
  };
  const head = (type: string, source: string) => ({
    step_index: step,
    source,
    type,
    status: "DONE",
    created_at: at(),
  });
  const usage = {
    model: ANTIGRAVITY_MODEL,
    input_tokens: 4200,
    cache_read_tokens: 18_000,
    output_tokens: 320,
  };
  for (const item of steps) {
    if ("user" in item) {
      emit(
        {
          ...head("USER_INPUT", "USER_EXPLICIT"),
          content: `<USER_REQUEST>\n${item.user}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${at()}.\n</ADDITIONAL_METADATA>`,
        },
        STEP_TYPES.USER_INPUT,
      );
    } else if ("reply" in item) {
      emit(
        { ...head("PLANNER_RESPONSE", "MODEL"), ...usage, content: item.reply },
        STEP_TYPES.PLANNER_RESPONSE,
      );
    } else {
      emit(
        {
          ...head("PLANNER_RESPONSE", "MODEL"),
          ...usage,
          thinking: item.thinking,
          tool_calls: item.calls.map((call) => ({
            name: call.name,
            args: call.args,
          })),
        },
        STEP_TYPES.PLANNER_RESPONSE,
      );
      for (const call of item.calls) {
        emit(
          {
            ...head("GENERIC", "MODEL"),
            content: `Created At: ${at()}\nCompleted At: ${at()}\n${call.output}`,
          },
          STEP_TYPES.GENERIC,
        );
      }
    }
  }
  const body = `${records.join("\n")}\n`;
  writeFileSync(join(logs, "transcript_full.jsonl"), body);
  writeFileSync(join(logs, "transcript.jsonl"), body);
  mkdirSync(join(store, "conversations"), { recursive: true });
  const db = loadSqliteDriver()!.open(join(store, "conversations", `${id}.db`));
  try {
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)",
    );
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?)");
    for (const [idx, type] of types) insert.run(idx, type, 3);
    insert.finalize();
  } finally {
    db.close();
  }
  // The catalog dates a conversation by its database mtime.
  const last = new Date(clock - 5_000);
  for (const file of [
    join(logs, "transcript_full.jsonl"),
    join(logs, "transcript.jsonl"),
    join(store, "conversations", `${id}.db`),
  ])
    utimesSync(file, last, last);
  return last.getTime();
}

/**
 * A stand-in `agy` that reports a supported version and answers the ACP
 * handshake with a model list, so Antigravity reads as installed. It never
 * runs a model; the captures do not send prompts.
 */
export function writeAgyStub(directory: string): string {
  const path = join(directory, "agy");
  writeFileSync(
    path,
    `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("1.5.14"); process.exit(0); }
const readline = require("node:readline");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const models = [
  { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
  { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
];
const setup = {
  models: { currentModelId: models[0].modelId, availableModels: models },
  configOptions: [{ id: "model", category: "model", type: "select", currentValue: models[0].modelId,
    options: models.map((m) => ({ value: m.modelId, name: m.name })) }],
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { version: "1.5.14" } } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "00000000-0000-4000-8000-000000000000", ...setup } });
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Not available in the screenshot fixture" } });
});
`,
    { mode: 0o755 },
  );
  return path;
}

const IMAGE_CACHE_REPLY = `Done. \`loadImage\` now keeps the last **200** images and serves them offline:

\`\`\`ts
const hit = await cache.get(url);
if (hit && !navigator.onLine) {
  return hit;
}
\`\`\`

All 11 image tests pass.`;

/**
 * A supervisor that hands work to other providers with the bundled `ya-v0`
 * command, then hears from Yep Anywhere when a worker reports completion.
 */
function supervisorTranscript(): AntigravityStep[] {
  const launch = (
    worker: (typeof BOSS_WORKERS)[number],
    model: string,
    cwd: string,
    receipt: string,
  ) => ({
    name: "run_command",
    args: {
      CommandLine: `ya-v0 new --model ${model} --cwd ${cwd} --title "${SESSIONS[worker].title}" --detach`,
    },
    output: `session=${SESSIONS[worker].id} receipt=${receipt}`,
  });
  return [
    {
      user: "Ship CSV order exports: the API endpoint, the dashboard dialog and a review. Use Opus for the API and Codex for the rest.",
    },
    {
      thinking: "Give each part to its own session.",
      calls: [
        launch("exportApi", "opus", "~/code/acme-api", "rcp_7f21"),
        launch("exportDialog", "sol", "~/code/northstar-web", "rcp_7f22"),
        launch("exportReview", "sol", "~/code/acme-api", "rcp_7f23"),
      ],
    },
    {
      reply:
        "Three sessions are running. I'll check their results as they report back.",
    },
    {
      user: wrapProjectBossNote(
        `${PROJECT_BOSS_NEWS_TEXT}\n- ${SESSIONS.exportReview.title} (session ${SESSIONS.exportReview.id}, codex, idle): Task complete now — The export uses the index and stays under 40 MB.`,
        PROJECT_BOSS_NEWS_TEXT,
      ),
    },
    {
      reply: `The query plan is approved. Two sessions are still working:

| Session | Agent | Status |
| --- | --- | --- |
| ${SESSIONS.exportApi.title} | Claude Opus 5.6 | Writing the streaming route |
| ${SESSIONS.exportDialog.title} | Codex GPT-6.2 Sol | Wiring up download progress |
| ${SESSIONS.exportReview.title} | Codex GPT-6.2 Sol | **Done**, no changes needed |

Nothing needs you right now.`,
    },
  ];
}

/** `agy`'s summaries index: each conversation's workspace, title and activity. */
function writeSummaries(
  store: string,
  rows: {
    id: string;
    cwd: string;
    title: string;
    stepCount: number;
    at: number;
  }[],
): void {
  const db = loadSqliteDriver()!.open(join(store, "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', workspace_uris TEXT NOT NULL, step_count INTEGER, last_modified_time TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)",
    );
    for (const row of rows)
      insert.run(
        row.id,
        row.title,
        JSON.stringify([pathToFileURL(row.cwd).href]),
        row.stepCount,
        new Date(row.at).toISOString(),
      );
    insert.finalize();
  } finally {
    db.close();
  }
}

function seedAntigravity(
  store: string,
  repos: Record<RepoName, string>,
  now: number,
): void {
  const mobile = repos["mobile-kit"];
  const minute = 60_000;
  const imageCacheAt = writeAntigravitySession(
    store,
    SESSIONS.imageCache.id,
    [
      {
        user: "Add an offline cache to the image loader so screens still show thumbnails without a connection.",
      },
      {
        thinking: "Inspect the loader and the existing storage helper.",
        calls: [
          {
            name: "read_file",
            args: { Path: join(mobile, "src/image/loadImage.ts") },
            output: MOBILE_CACHE_V1,
          },
        ],
      },
      {
        thinking: "Write the cached loader and run the image tests.",
        calls: [
          {
            name: "write_file",
            args: {
              Path: join(mobile, "src/image/loadImage.ts"),
              Content: MOBILE_CACHE_V2,
            },
            output: "File written.",
          },
          {
            name: "run_command",
            args: { CommandLine: "pnpm jest src/image" },
            output:
              "PASS src/image/loadImage.test.ts\nPASS src/image/storage.test.ts\n\nTests:       11 passed, 11 total\nTime:        2.06 s",
          },
        ],
      },
      { reply: IMAGE_CACHE_REPLY },
      {
        user: "Nice. Can the cache size be configured per screen?",
      },
      {
        reply:
          "Yes. An optional `maxEntries` per call would let a gallery keep 500 thumbnails while the feed stays at 200. Want me to add it?",
      },
    ],
    now - 18 * minute,
  );
  const supervisorSteps = supervisorTranscript();
  const supervisorAt = writeAntigravitySession(
    store,
    SESSIONS.supervisor.id,
    supervisorSteps,
    now - 1.5 * minute,
  );
  const releaseChecklistAt = writeAntigravitySession(
    store,
    SESSIONS.releaseChecklist.id,
    [
      { user: "Write a release checklist for the mobile-kit npm package." },
      {
        reply:
          "Added `RELEASING.md` with version bump, changelog, `npm pack` dry run, tag and publish steps.",
      },
    ],
    now - 3 * 60 * minute,
  );
  writeSummaries(store, [
    {
      id: SESSIONS.supervisor.id,
      cwd: repos["acme-api"],
      title: SESSIONS.supervisor.title,
      stepCount: supervisorSteps.length,
      at: supervisorAt,
    },
    {
      id: SESSIONS.imageCache.id,
      cwd: mobile,
      title: SESSIONS.imageCache.title,
      stepCount: 9,
      at: imageCacheAt,
    },
    {
      id: SESSIONS.releaseChecklist.id,
      cwd: mobile,
      title: SESSIONS.releaseChecklist.title,
      stepCount: 2,
      at: releaseChecklistAt,
    },
  ]);
}

// ---------------------------------------------------------------------------

export function seedMarketingWorkspace(options: {
  home: string;
  claudeSessionsDir: string;
  codexSessionsDir: string;
  antigravityStore: string;
  now: number;
}): MarketingWorkspace {
  const code = join(options.home, "code");
  const repos = {
    "acme-api": join(code, "acme-api"),
    "northstar-web": join(code, "northstar-web"),
    "mobile-kit": join(code, "mobile-kit"),
  } satisfies Record<RepoName, string>;
  for (const path of Object.values(repos)) mkdirSync(path, { recursive: true });
  createAcmeApi(repos["acme-api"], options.now);
  createNorthstarWeb(repos["northstar-web"], options.now);
  createMobileKit(repos["mobile-kit"], options.now);
  seedClaude(options.claudeSessionsDir, repos, options.now);
  seedCodex(options.codexSessionsDir, repos, options.now);
  seedAntigravity(options.antigravityStore, repos, options.now);
  return { repos, sessions: SESSIONS };
}
