import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProvidersRoutes } from "../../../src/routes/providers.js";
import { AntigravityProvider } from "../../../src/sdk/providers/antigravity.js";
import { retainedAntigravityReading } from "../../../src/sdk/providers/antigravity-usage.js";

it("lets a reading stand in for failed ones for an hour", () => {
  const reading = {
    quota: { "gemini-5h": { remaining_fraction: 0.5 } },
    fetchedAt: "2026-12-23T00:00:00.000Z",
  };
  const at = (time: string) =>
    retainedAntigravityReading(reading, Date.parse(time));
  expect(at("2026-12-23T00:59:00Z")).toEqual(reading);
  expect(at("2026-12-23T01:01:00Z")).toBeNull();
});

const agy = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
if (process.stdin.isTTY || process.argv.slice(2).join(' ') !== 'usage --json') process.exit(1);
if (process.env.AGENT_YA_V0_AUTHORIZATION) process.exit(2);
if (process.env.AGY_TEST_FAIL) process.exit(3);
appendFileSync(process.env.AGY_TEST_RUNS, process.pid + '\\n');
console.log(JSON.stringify({
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [{ buckets: [
    { id: 'gemini-5h', remaining_fraction: 0, reset_time: '2026-11-21T21:00:27Z' },
    { id: '3p-weekly', remaining_fraction: 0.75, reset_time: '1970-01-01T00:00:00Z' },
    { id: 'gemini-argon-wtu-weekly', remaining_fraction: 0.5 },
    { id: 'gemini-weekly', remaining_fraction: 1, disabled: true },
    { id: 'unrecognized-5h', remaining_fraction: 0 },
  ] }] } },
}));
`;

it.skipIf(!["darwin", "linux"].includes(process.platform))(
  "coalesces official CLI usage reads and applies quota to its model family",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ya-test-agy-usage-"));
    const executable = join(directory, "agy");
    const runs = join(directory, "runs");
    const url = "/antigravity/subscription-usage";
    try {
      await writeFile(executable, agy, { mode: 0o755 });
      vi.stubEnv("ANTIGRAVITY_ACP_PATH", executable);
      vi.stubEnv("AGY_TEST_RUNS", runs);
      vi.stubEnv("AGENT_YA_V0_AUTHORIZATION", "test-private-credential");
      for (const key of [
        "CLOUD_CODE_URL",
        "AGY_LLM_GATEWAY_URL",
        "AGY_ACP_CCPA_PROJECT",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
      ]) {
        vi.stubEnv(key, undefined);
      }
      const provider = new AntigravityProvider();
      vi.spyOn(provider, "getAuthStatus").mockResolvedValue({
        installed: true,
        authenticated: true,
        enabled: true,
      });
      vi.spyOn(provider, "getAvailableModels").mockResolvedValue([
        { id: "default", name: "Antigravity default" },
        { id: "gemini-4-neon", name: "Gemini 4 Neon" },
        { id: "gemini-4-argon", name: "Gemini 4 Argon" },
        { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { id: "gpt-oss-120b", name: "GPT-OSS 120B" },
      ]);
      const routes = createProvidersRoutes({ providers: [provider] });
      const responses = await Promise.all([
        routes.request(url),
        routes.request(`${url}?refresh=1`),
        routes.request(`${url}?refresh=1`),
      ]);
      const results = await Promise.all(
        responses.map((response) => response.json()),
      );
      expect(results[0]).toEqual({
        usage: {
          provider: "antigravity",
          fetchedAt: expect.any(String),
          windows: [
            {
              id: "antigravity:gemini-5h",
              usedPercent: 100,
              windowDurationMinutes: 300,
              resetsAt: "2026-11-21T21:00:27.000Z",
              scope: {
                type: "models",
                label: "Gemini",
                modelIds: ["gemini-4-neon"],
              },
            },
            {
              id: "antigravity:gemini-argon-wtu-weekly",
              usedPercent: 50,
              windowDurationMinutes: 10_080,
              scope: {
                type: "models",
                label: "Gemini Argon",
                modelIds: ["gemini-4-argon"],
              },
            },
            {
              id: "antigravity:3p-weekly",
              usedPercent: 25,
              windowDurationMinutes: 10_080,
              scope: {
                type: "models",
                label: "Claude & GPT",
                modelIds: ["claude-opus-5-5", "gpt-oss-120b"],
              },
            },
          ],
        },
      });
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
      expect(await (await routes.request(url)).json()).toEqual(results[0]);
      const pids = (await readFile(runs, "utf8")).trim().split("\n");
      expect(pids).toHaveLength(1);
      expect(() => process.kill(Number(pids[0]), 0)).toThrow(/ESRCH/);

      // The Gemini window reset long ago, so only the others can stand in.
      vi.stubEnv("AGY_TEST_FAIL", "1");
      const failed = await (await routes.request(`${url}?refresh=1`)).json();
      expect(failed.usage.fetchedAt).toBe(results[0].usage.fetchedAt);
      expect(failed.usage.windows).toEqual(results[0].usage.windows.slice(1));

      vi.stubEnv("CLOUD_CODE_URL", "http://127.0.0.1:8421");
      expect(await (await routes.request(`${url}?refresh=1`)).json()).toEqual({
        usage: null,
      });
      expect((await readFile(runs, "utf8")).trim().split("\n")).toEqual(pids);
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
