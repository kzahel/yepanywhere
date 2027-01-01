import type { NewSessionDefaults } from "@yep-anywhere/shared";
import { expect, it, vi } from "vitest";
import {
  type LaunchDefaults,
  resolveLaunch,
} from "../../src/core-api/launch-resolution.js";

const levels = (...supportedEffortLevels: string[]) => ({
  supportedEffortLevels,
});
const CATALOGS: Record<string, { id: string; resolvedModel?: string }[]> = {
  claude: [
    { id: "default" },
    { id: "opus", resolvedModel: "claude-opus-5-6", ...levels("high", "max") },
    { id: "haiku", ...levels("low") },
  ],
  codex: [
    { id: "gpt-6.3-astra", ...levels("high") },
    { id: "gpt-6.2-sol", ...levels("high") },
    { id: "gpt-6.1-sol" },
  ],
  antigravity: [{ id: "claude-opus-5-5" }, { id: "gemini-4-neon" }],
  pi: [{ id: "anthropic/claude-opus-5-6" }],
};
const resolve = (
  body: Record<string, unknown>,
  defaults: LaunchDefaults = {},
) =>
  resolveLaunch(body, {
    ...defaults,
    providers: Object.keys(CATALOGS).map((id) => ({ id })),
    catalog: async (provider) => CATALOGS[provider],
  });

it.each([
  ["opus", { provider: "claude", model: "opus" }],
  ["Sol", { provider: "codex", model: "gpt-6.2-sol" }],
  ["neon", { provider: "antigravity", model: "gemini-4-neon" }],
  // A vendor's own harness, though Antigravity lists this one.
  ["claude-opus-5-5", { provider: "claude", model: "claude-opus-5-5" }],
  ["gpt-6-luna", { provider: "codex", model: "gpt-6-luna" }],
  [
    "anthropic/claude-opus-5-6",
    { provider: "pi", model: "anthropic/claude-opus-5-6" },
  ],
])("%s picks its harness and model", async (model, expected) => {
  expect(await resolve({ model })).toEqual(expected);
});

it("prefers a saved short name, and explains an unknown one", async () => {
  const modelNames = {
    opus: { provider: "pi", model: "anthropic/claude-opus-5-6" },
    review: { provider: "codex" },
  } as const;
  expect(await resolve({ model: "opus" }, { modelNames })).toEqual({
    provider: "pi",
    model: "anthropic/claude-opus-5-6",
  });
  expect(await resolve({ model: "review" }, { modelNames })).toEqual({
    provider: "codex",
  });
  await expect(resolve({ model: "opsu" }, { modelNames })).rejects.toThrow(
    /"opsu".*review.*opus/s,
  );
  await expect(resolve({ model: "constructor" })).rejects.toThrow(/No enabled/);
});

it("leaves an exact request alone, and reads no catalog for it", async () => {
  const catalog = vi.fn(async () => undefined);
  const body = { provider: "codex", model: "gpt-6.1-sol", prompt: "x" };
  const newSession: NewSessionDefaults = {
    provider: "claude",
    permissionMode: "bypassPermissions",
    providers: { codex: { thinkingMode: "on", effortLevel: "high" } },
  };
  expect(
    await resolveLaunch(body, {
      newSession,
      providers: [{ id: "codex" }],
      catalog,
    }),
  ).toEqual(body);
  expect(catalog).not.toHaveBeenCalled();
  // A short name still works beside its harness.
  expect(await resolve({ provider: "codex", model: "sol" })).toEqual({
    provider: "codex",
    model: "gpt-6.2-sol",
  });
  // A router pool has a catalog of its own.
  const pooled = { provider: "codex", model: "sol", routerPoolId: "p" };
  expect(await resolve(pooled)).toEqual(pooled);
});

const newSession: NewSessionDefaults = {
  provider: "claude",
  permissionMode: "bypassPermissions",
  providers: {
    claude: { model: "opus", thinkingMode: "on", effortLevel: "max" },
    codex: { model: "gpt-6.3-astra", routerPoolId: "pool" },
  },
};
const workers: NewSessionDefaults = {
  provider: "codex",
  permissionMode: "auto",
  providers: {
    codex: { model: "gpt-6.2-sol", thinkingMode: "on", effortLevel: "high" },
  },
};

it("gives a boss's sessions its own defaults, then the usual ones", async () => {
  const boss = { boss: { workers }, newSession, callerProvider: "claude" };
  expect(await resolve({}, boss)).toEqual({
    provider: "codex",
    model: "gpt-6.2-sol",
    thinking: "on:high",
    permissionMode: "auto",
    // The boss's router account cannot serve another harness.
    routing: "direct",
  });
  expect(
    await resolve({ model: "opus", permissionMode: "plan" }, boss),
  ).toEqual({
    provider: "claude",
    model: "opus",
    thinking: "on:high",
    permissionMode: "plan",
  });
  // Haiku has no such effort level, so it keeps its own default.
  expect(await resolve({ model: "haiku" }, boss)).not.toHaveProperty(
    "thinking",
  );
  expect(await resolve({ model: "opus", thinking: "off" }, boss)).toMatchObject(
    { thinking: "off" },
  );
  expect(await resolve({ provider: "codex" }, { ...boss, boss: {} })).toEqual({
    provider: "codex",
    model: "gpt-6.3-astra",
    routerPoolId: "pool",
    permissionMode: "bypassPermissions",
  });
});

it("takes effort above high only from the request or the boss's settings", async () => {
  expect(await resolve({ thinking: "on:max" }, { newSession })).toMatchObject({
    thinking: "on:max",
  });
  const strong: NewSessionDefaults = {
    provider: "claude",
    providers: {
      claude: { model: "opus", thinkingMode: "on", effortLevel: "xhigh" },
    },
  };
  expect(
    await resolve({}, { boss: { workers: strong }, newSession }),
  ).toMatchObject({ thinking: "on:xhigh" });
  expect(await resolve({}, { newSession: strong })).toMatchObject({
    thinking: "on:high",
  });
});

it("fills in defaults for other callers only when they name no harness or model", async () => {
  expect(await resolve({}, { newSession })).toMatchObject({
    provider: "claude",
    model: "opus",
    thinking: "on:high",
    permissionMode: "bypassPermissions",
  });
  expect(await resolve({ provider: "claude" }, { newSession })).toEqual({
    provider: "claude",
  });
  await expect(resolve({})).rejects.toThrow(/no default is saved/);
  // The mode was chosen together with a sandbox this launch does not have.
  expect(
    await resolve(
      {},
      { newSession: { ...newSession, sandboxLevel: "project-write" } },
    ),
  ).not.toHaveProperty("permissionMode");
});

it("keeps an exact model and a router's own names from saved short names", async () => {
  const modelNames = {
    "gpt-6.2-sol": { provider: "codex", model: "gpt-6.3-astra" },
    sol: { provider: "codex", model: "gpt-6.1-sol" },
  } as const;
  const exact = { provider: "codex", model: "gpt-6.2-sol" };
  expect(await resolve(exact, { modelNames })).toEqual(exact);
  expect(
    await resolve({ provider: "codex", model: "sol" }, { modelNames }),
  ).toEqual({ provider: "codex", model: "gpt-6.1-sol" });
  expect(
    await resolve({ model: "sol", routerPoolId: "p" }, { modelNames }),
  ).toEqual({ provider: "codex", model: "sol", routerPoolId: "p" });
});

it("starts directly when the model name leaves the caller's harness", async () => {
  const caller = { callerProvider: "claude" };
  expect(await resolve({ model: "sol" }, caller)).toEqual({
    provider: "codex",
    model: "gpt-6.2-sol",
    routing: "direct",
  });
  expect(await resolve({ model: "opus" }, caller)).not.toHaveProperty(
    "routing",
  );
  // With the harness named, the mismatch stays the caller's to settle.
  expect(
    await resolve({ provider: "codex", model: "gpt-6.2-sol" }, caller),
  ).not.toHaveProperty("routing");
});

it("uses a router pool and tier saved for a boss's sessions, and no sandboxed mode", async () => {
  const pooled = await resolve(
    {},
    {
      callerProvider: "codex",
      newSession,
      boss: {
        workers: {
          provider: "codex",
          permissionMode: "bypassPermissions",
          sandboxLevel: "project-write",
          providers: {
            codex: {
              model: "gpt-6.2-sol",
              serviceTier: "priority",
              routerPoolId: "b",
            },
          },
        },
      },
    },
  );
  expect(pooled).toEqual({
    provider: "codex",
    model: "gpt-6.2-sol",
    serviceTier: "priority",
    routerPoolId: "b",
    // From New Session, which is not sandboxed here.
    permissionMode: "bypassPermissions",
  });
  expect(
    await resolve(
      { provider: "codex" },
      {
        boss: {
          workers: {
            permissionMode: "bypassPermissions",
            sandboxLevel: "project-write",
          },
        },
      },
    ),
  ).not.toHaveProperty("permissionMode");
});
