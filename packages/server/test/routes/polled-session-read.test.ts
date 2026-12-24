import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { actingUsername } from "../../src/auth/limitedLaunchPolicy.js";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
} from "../../src/auth/principal.js";
import { recentSupportedCommands } from "../../src/routes/recent-slash-commands.js";
import { sharedConcurrentGet } from "../../src/routes/shared-concurrent-get.js";
import type { Process } from "../../src/supervisor/Process.js";

it("runs one read for identical concurrent requests and a new one afterwards", async () => {
  let runs = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    for (const resolve of waiting.splice(0)) resolve();
  };
  const app = new Hono();
  app.get(
    "/detail/:id",
    sharedConcurrentGet(async (c) => {
      const run = ++runs;
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
      c.header("Server-Timing", "ya-total;dur=1");
      return c.json({
        id: c.req.param("id"),
        after: c.req.query("after"),
        run,
      });
    }),
  );

  const first = app.request("/detail/a?after=1");
  const second = app.request("/detail/a?after=1");
  const other = app.request("/detail/a?after=2");
  await vi.waitFor(() => expect(waiting).toHaveLength(2));
  expect(runs).toBe(2);
  release();
  const [a, b] = await Promise.all([first, second]);
  expect(b.headers.get("Server-Timing")).toBe("ya-total;dur=1");
  expect(await a.json()).toEqual(await b.json());

  const later = app.request("/detail/a?after=1");
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  release();
  expect(((await (await later).json()) as { run: number }).run).toBe(3);
  await other;
});

it("runs a read behind one that failed in flight", async () => {
  let runs = 0;
  let fail = () => {};
  const app = new Hono();
  app.onError((error, c) => c.text(error.message, 500));
  app.get(
    "/detail",
    sharedConcurrentGet(async (c) => {
      if (++runs === 1)
        await new Promise<void>((_, reject) => {
          fail = () => reject(new Error("read failed"));
        });
      return c.json({ run: runs });
    }),
  );
  const failing = app.request("/detail");
  await vi.waitFor(() => expect(runs).toBe(1));
  const behind = [app.request("/detail"), app.request("/detail")];
  fail();
  expect((await failing).status).toBe(500);
  for (const response of await Promise.all(behind))
    expect(await response.json()).toEqual({ run: 2 });
});

it("never answers one user's read with another user's response", async () => {
  const waiting: (() => void)[] = [];
  const app = new Hono<{ Variables: { [PRINCIPAL_VARIABLE]: Principal } }>();
  app.use(async (c, next) => {
    const username = c.req.header("x-test-user");
    if (username)
      c.set(PRINCIPAL_VARIABLE, { kind: "limited", username } as Principal);
    await next();
  });
  app.get(
    "/detail",
    sharedConcurrentGet(async (c) => {
      const user = actingUsername(c) ?? "superuser";
      await new Promise<void>((resolve) => waiting.push(resolve));
      return c.json({ user });
    }),
  );
  const owner = app.request("/detail");
  const lana = app.request("/detail", { headers: { "x-test-user": "lana" } });
  await vi.waitFor(() => expect(waiting).toHaveLength(2));
  for (const resolve of waiting) resolve();
  expect(await (await owner).json()).toEqual({ user: "superuser" });
  expect(await (await lana).json()).toEqual({ user: "lana" });
});

it("answers a polled read from the last command inventory and refreshes it behind", async () => {
  let asked = 0;
  let pending: (() => void) | undefined;
  const process = {
    supportedCommands: async () => {
      const inventory = [{ name: `skill-${++asked}`, description: "" }];
      if (asked > 1) await new Promise<void>((resolve) => (pending = resolve));
      return inventory;
    },
  } as unknown as Process;
  const names = async () =>
    (await recentSupportedCommands(process))?.map((command) => command.name);

  expect(await names()).toEqual(["skill-1"]);
  expect(await names()).toEqual(["skill-1"]);
  expect(asked).toBe(1);

  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  try {
    // The provider has not answered the refresh, yet the read returns.
    expect(await names()).toEqual(["skill-1"]);
    expect(await names()).toEqual(["skill-1"]);
    expect(asked).toBe(2);
    pending?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await names()).toEqual(["skill-2"]);
  } finally {
    Date.now = realNow;
  }
});
