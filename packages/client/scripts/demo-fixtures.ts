/**
 * Regenerates the static interactive demo's workspace (plan 202 step 6):
 *
 *   pnpm --filter @yep-anywhere/client demo:fixtures
 *
 * Boots the disposable, fictional marketing fixture server (the same
 * workspace the marketing screenshots use), reads the API responses the real
 * client needs, and writes them to src/demo/fixtures/workspace.json. The demo
 * replays those responses from an in-browser transport, so every transcript,
 * diff and highlight is what the real server renders, not a marketing copy.
 *
 * Scripted continuations (approval follow-ups, replies to a typed prompt, the
 * running Codex session) are seeded as extra Claude transcripts in a separate
 * scratch project and read back through the same server, so their Markdown,
 * diff and code highlighting are server-rendered too.
 *
 * Nothing here reads the developer's own YA data or transcripts; the write is
 * refused when the temporary path, the OS user name or the host name reaches
 * the output.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import {
  type FleetInboxItem,
  toUrlProjectId,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { InstallService } from "../../server/src/services/InstallService.js";
import {
  disposeYaServerProcess,
  startYaServerProcess,
  type YaServerProcess,
} from "../e2e/support/ya-server-process.js";
import {
  ANTIGRAVITY_MODEL,
  BOSS_WORKERS,
  CLAUDE_MODEL,
  CODEX_MODEL,
  type ClaudeTurn,
  type RepoName,
  SESSION_LABELS,
  SESSIONS,
  bashResult,
  edit,
  readResult,
  seedMarketingWorkspace,
  writeAgyStub,
  writeClaudeSession,
} from "./marketing-fixtures";
import { bossRoster, fleetSnapshot } from "./marketing-live-state";

const clientRoot = resolve(import.meta.dirname, "..");
const OUT = join(clientRoot, "src", "demo", "fixtures", "workspace.json");
const DISPLAY_HOME = "/Users/alex-dev";
const REPOS: RepoName[] = ["acme-api", "northstar-web", "mobile-kit"];
const SHOWN_PROVIDERS = new Set(["claude", "codex", "antigravity"]);
const PROVIDER_MODELS: Record<string, string> = {
  claude: CLAUDE_MODEL,
  codex: CODEX_MODEL,
  antigravity: ANTIGRAVITY_MODEL,
};
const RELAY_URL = "wss://relay.yepanywhere.com/ws";
const RELAY_USER = "alex-dev";

type Json = Record<string, unknown>;

/** Live state the demo starts with (the transcripts alone are at rest). */
const PENDING_TOOL: Partial<Record<keyof typeof SESSIONS, string>> = {
  webhookFlake: "Edit",
  nodeUpgrade: "Bash",
};
const RUNNING: (keyof typeof SESSIONS)[] = [
  "dashboardPerf",
  "exportApi",
  "exportDialog",
];

// ---------------------------------------------------------------------------
// Scripted continuations
// ---------------------------------------------------------------------------

interface Carrier {
  /** Script name the demo engine plays. */
  name: string;
  repo: RepoName;
  /** Original pending tool call this script resolves, if any. */
  resolves?: keyof typeof SESSIONS;
  /** The resolving tool result is a refusal. */
  denied?: boolean;
  turn: ClaudeTurn;
}

const DEMO_NOTE =
  "> **Demo note:** replies in this demo are scripted and run entirely in your browser. Install Yep Anywhere to supervise Claude Code, Codex or Antigravity on your own machine.";

const DENIED_RESULT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

function carriers(repos: Record<RepoName, string>): Carrier[] {
  const acme = repos["acme-api"];
  const northstar = repos["northstar-web"];
  const mobile = repos["mobile-kit"];
  const backoffEdit = edit(
    join(acme, "src/lib/backoff.ts"),
    "  attempt: number,\n): number {\n  const jitter = Math.random();",
    "  attempt: number,\n  random = Math.random,\n): number {\n  const jitter = random();",
  );
  return [
    {
      name: "approve:webhookFlake",
      repo: "acme-api",
      resolves: "webhookFlake",
      turn: {
        user: "carrier",
        steps: [
          backoffEdit,
          edit(
            join(acme, "test/retry.test.ts"),
            "    const result = retryWebhook(send, { attempts: 3, baseDelayMs: 200 });\n    await new Promise((resolve) => setTimeout(resolve, 250));",
            "    const result = retryWebhook(send, {\n      attempts: 3,\n      baseDelayMs: 200,\n      random: () => 0.5,\n    });\n    await vi.advanceTimersByTimeAsync(250);",
          ),
          {
            tool: "Bash",
            input: {
              command: "pnpm vitest run test/retry.test.ts --repeat 50",
              description: "Run the retry test 50 times",
            },
            ...bashResult(
              [
                " RUN  v3.2.4 /Users/alex-dev/code/acme-api",
                "",
                " ✓ test/retry.test.ts (50 tests) 412ms",
                "",
                " Test Files  1 passed (1)",
                "      Tests  50 passed (50)",
                "   Duration  1.31s",
              ].join("\n"),
            ),
          },
          {
            text: [
              "Fixed. The retry test is now deterministic:",
              "",
              "- `backoff()` takes an optional `random` source (production still uses `Math.random`).",
              "- The test pins jitter to `0.5` and advances fake timers instead of sleeping 250 ms.",
              "",
              "```ts",
              "const result = retryWebhook(send, {",
              "  attempts: 3,",
              "  baseDelayMs: 200,",
              "  random: () => 0.5,",
              "});",
              "await vi.advanceTimersByTimeAsync(250);",
              "```",
              "",
              "| Check | Result |",
              "| --- | --- |",
              "| `retry.test.ts` × 50 | 50 passed |",
              "| Wall time | 1.3 s |",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "deny:webhookFlake",
      repo: "acme-api",
      resolves: "webhookFlake",
      denied: true,
      turn: {
        user: "carrier",
        steps: [
          { ...backoffEdit, result: DENIED_RESULT, toolUseResult: undefined },
          {
            text: [
              "Understood — I left `src/lib/backoff.ts` unchanged.",
              "",
              "If you'd rather not touch production code, the test can control the clock instead:",
              "",
              "```ts",
              "vi.useFakeTimers();",
              'vi.spyOn(Math, "random").mockReturnValue(0.5);',
              "```",
              "",
              "Tell me which approach you prefer and I'll make the change.",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "approve:nodeUpgrade",
      repo: "acme-api",
      resolves: "nodeUpgrade",
      turn: {
        user: "carrier",
        steps: [
          {
            tool: "Bash",
            input: { command: "pnpm test" },
            ...bashResult(
              [
                " RUN  v3.2.4 /Users/alex-dev/code/acme-api",
                "",
                " ✓ test/orders.test.ts (9 tests) 88ms",
                " ✓ test/rateLimit.test.ts (5 tests) 41ms",
                " ✓ test/retry.test.ts (1 test) 262ms",
                "",
                " Test Files  3 passed (3)",
                "      Tests  15 passed (15)",
                "   Duration  1.02s",
              ].join("\n"),
            ),
          },
          {
            text: [
              "All **15 tests pass on Node 24**.",
              "",
              '- `package.json` now declares `"engines": { "node": ">=24" }`.',
              "- The lockfile was refreshed; no direct dependency changed major version.",
              "",
              "Next I'd bump the CI matrix in `.github/workflows/test.yml` to Node 24. Want me to?",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "deny:nodeUpgrade",
      repo: "acme-api",
      resolves: "nodeUpgrade",
      denied: true,
      turn: {
        user: "carrier",
        steps: [
          {
            tool: "Bash",
            input: { command: "pnpm test" },
            result: DENIED_RESULT,
          },
          {
            text: [
              "No problem, I won't run the suite. The upgrade itself is done:",
              "",
              "1. `engines.node` is `>=24`.",
              "2. `pnpm install` refreshed the lockfile cleanly.",
              "",
              "Run `pnpm test` whenever you're ready, or ask me to.",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "continue:dashboardPerf",
      repo: "northstar-web",
      turn: {
        user: "carrier",
        steps: [
          edit(
            join(northstar, "src/dashboard/ProjectGrid.tsx"),
            "  const rows = projects\n    .filter((project) => matches(project, query))\n    .sort(byUpdatedAt);",
            "  const rows = useMemo(\n    () =>\n      projects\n        .filter((project) => matches(project, query))\n        .sort(byUpdatedAt),\n    [projects, query],\n  );",
          ),
          {
            tool: "Bash",
            input: { command: "pnpm vitest bench src/dashboard" },
            ...bashResult(
              [
                " ✓ src/dashboard/ProjectGrid.bench.ts",
                "   name                 hz     mean",
                "   render 500 rows    8.93    112ms",
              ].join("\n"),
            ),
          },
          {
            text: [
              "The dashboard now renders 500 projects in **112 ms** (was 1,842 ms).",
              "",
              "| Change | Effect |",
              "| --- | --- |",
              "| Memoize the filtered, sorted rows | Sorting runs once per data change |",
              "| Virtualize the grid | Only visible rows mount |",
              "",
              "```tsx",
              "const rows = useMemo(",
              "  () => projects.filter((p) => matches(p, query)).sort(byUpdatedAt),",
              "  [projects, query],",
              ");",
              "```",
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "continue:exportApi",
      repo: "acme-api",
      turn: {
        user: "carrier",
        steps: [
          {
            tool: "Bash",
            input: {
              command: "pnpm vitest run test/export.test.ts",
              description: "Run the streaming CSV export tests",
            },
            ...bashResult(
              [
                " RUN  v3.2.4 /Users/alex-dev/code/acme-api",
                "",
                " ✓ test/export.test.ts (6 tests) 318ms",
                "",
                " Test Files  1 passed (1)",
                "      Tests  6 passed (6)",
                "   Duration  0.94s",
              ].join("\n"),
            ),
          },
          {
            text: [
              "`GET /v1/orders/export` is ready and tested.",
              "",
              "- Streams rows from a keyset cursor in batches of 500 so memory stays flat.",
              "- Sets `Content-Type: text/csv; charset=utf-8` and escapes quoted fields.",
              "- All **6 export tests** pass.",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "continue:exportDialog",
      repo: "northstar-web",
      turn: {
        user: "carrier",
        steps: [
          {
            tool: "Bash",
            input: {
              command: "pnpm test export-dialog",
              description: "Run the export dialog unit tests",
            },
            ...bashResult(
              [
                " ✓ src/orders/ExportDialog.test.tsx (5 tests) 241ms",
                "",
                " Test Files  1 passed (1)",
                "      Tests  5 passed (5)",
              ].join("\n"),
            ),
          },
          {
            text: [
              "The export dialog is wired to `GET /v1/orders/export`.",
              "",
              "- Date-range inputs reuse `@northstar/forms`.",
              "- Streams the response body so the progress bar tracks rows received.",
              "- **5 tests** pass.",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "reply:acme-api",
      repo: "acme-api",
      turn: {
        user: "carrier",
        steps: [
          {
            tool: "Grep",
            input: {
              pattern: "rateLimit",
              path: "src",
              output_mode: "content",
            },
            result:
              "src/middleware/rateLimit.ts:8:export function rateLimit(options: RateLimitOptions): RequestHandler {\nsrc/routes/orders.ts:9:const createOrderLimit = rateLimit({",
            toolUseResult: {
              mode: "content",
              numFiles: 2,
              filenames: [],
              content:
                "src/middleware/rateLimit.ts:8:export function rateLimit(options: RateLimitOptions): RequestHandler {\nsrc/routes/orders.ts:9:const createOrderLimit = rateLimit({",
              numLines: 2,
            },
          },
          {
            text: [
              "I checked how `acme-api` wires its middleware. The cleanest place for this is next to the existing limiter:",
              "",
              "```ts",
              "export const updateOrderLimit = rateLimit({",
              "  windowMs: 60_000,",
              "  max: config.rateLimit.updateOrder,",
              "  key: (req) => req.apiKey.id,",
              "});",
              "```",
              "",
              "| Step | Status |",
              "| --- | --- |",
              "| Find the limiter | done |",
              "| Draft the change | ready for review |",
              "",
              "Want me to apply it and add a test?",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "reply:northstar-web",
      repo: "northstar-web",
      turn: {
        user: "carrier",
        steps: [
          {
            tool: "Read",
            input: {
              file_path: join(northstar, "src/settings/SettingsForm.tsx"),
            },
            ...readResult(
              join(northstar, "src/settings/SettingsForm.tsx"),
              'import { Form, SubmitButton, Switch, TextField } from "@northstar/forms";\n\nexport function SettingsForm({ initial }: { initial: Preferences }) {\n  return (\n    <Form initial={initial} onSubmit={savePreferences}>\n      <TextField name="displayName" label="Display name" />\n      <Switch name="digest" label="Weekly digest" />\n      <SubmitButton>Save</SubmitButton>\n    </Form>\n  );\n}\n',
            ),
          },
          {
            text: [
              "Here's how I'd approach that in `northstar-web`, following the new form components:",
              "",
              "```tsx",
              "<Form initial={initial} onSubmit={savePreferences}>",
              '  <TextField name="displayName" label="Display name" />',
              '  <Switch name="digest" label="Weekly digest" />',
              "  <SubmitButton>Save</SubmitButton>",
              "</Form>",
              "```",
              "",
              "- Validation stays in `@northstar/forms`, so the page keeps no local state.",
              "- The existing Playwright smoke test covers the save path.",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
    {
      name: "reply:mobile-kit",
      repo: "mobile-kit",
      turn: {
        user: "carrier",
        steps: [
          {
            tool: "Read",
            input: { file_path: join(mobile, "src/image/loadImage.ts") },
            ...readResult(
              join(mobile, "src/image/loadImage.ts"),
              'import { fetchBlob } from "./http";\nimport { openCache } from "./storage";\n\nconst cache = openCache("images", { maxEntries: 200 });\n\nexport async function loadImage(url: string): Promise<Blob> {\n  const hit = await cache.get(url);\n  if (hit && !navigator.onLine) return hit;\n  const blob = await fetchBlob(url);\n  await cache.put(url, blob);\n  return blob;\n}\n',
            ),
          },
          {
            text: [
              "`mobile-kit` already has an offline image cache, so this is a small change:",
              "",
              "```ts",
              "export async function loadImage(",
              "  url: string,",
              "  { maxEntries = 200 }: { maxEntries?: number } = {},",
              "): Promise<Blob> {",
              '  const cache = openCache("images", { maxEntries });',
              "  // ...",
              "}",
              "```",
              "",
              "1. Add the option with the current default.",
              "2. Pass `maxEntries: 500` from the gallery screen.",
              "",
              DEMO_NOTE,
            ].join("\n"),
          },
        ],
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

function signIn(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(signIn);
  if (!value || typeof value !== "object") return value;
  const record = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, signIn(entry)]),
  );
  if (typeof record.name !== "string" || !("installed" in record))
    return record;
  if (!SHOWN_PROVIDERS.has(record.name))
    return {
      ...record,
      installed: false,
      authenticated: false,
      enabled: false,
    };
  const { loginCommand: _loginCommand, ...rest } = record;
  return {
    ...rest,
    installed: true,
    authenticated: true,
    enabled: true,
    modelCatalog: { source: "live", fetchedAt: new Date().toISOString() },
  };
}

async function main(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ya-demo-fixtures-")));
  let server: YaServerProcess | undefined;
  try {
    const home = join(root, "home");
    const paths = {
      tempDir: root,
      profileDir: home,
      dataDir: join(root, "ya-data"),
      claudeSessionsDir: join(home, "claude", "projects"),
      codexSessionsDir: join(home, "codex", "sessions"),
    };
    for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const workspace = seedMarketingWorkspace({
      home,
      claudeSessionsDir: paths.claudeSessionsDir,
      codexSessionsDir: paths.codexSessionsDir,
      antigravityStore: join(home, ".gemini", "antigravity-cli"),
      now,
    });
    // gaps/phone-diff-hunk-layout-update-loop.md: the phone diff modal loops
    // on a hunk whose height is close to the screen's. The demo's copy of
    // orders.ts makes the same rate-limit change as the screenshots, kept
    // compact so every hunk stays well below a phone's height.
    const ordersPath = join(
      workspace.repos["acme-api"],
      "src/routes/orders.ts",
    );
    const orders = readFileSync(ordersPath, "utf8");
    const limitedPost =
      'orders.post("/v1/orders", requireApiKey, createOrderLimit, async (req, res) => {';
    if (!orders.includes("createOrderLimit"))
      throw new Error("orders.ts no longer declares createOrderLimit");
    execFileSync("git", [
      "-C",
      workspace.repos["acme-api"],
      "checkout",
      "--",
      "src/routes/orders.ts",
    ]);
    const committed = readFileSync(ordersPath, "utf8");
    const compact = committed
      .replace(
        'import { requireApiKey } from "../middleware/auth";',
        [
          'import { requireApiKey } from "../middleware/auth";',
          'import { rateLimit } from "../middleware/rateLimit";',
          'import { config } from "../config";',
        ].join("\n"),
      )
      .replace(
        "export const orders = Router();",
        [
          "export const orders = Router();",
          "",
          "const createOrderLimit = rateLimit({",
          '  bucket: "orders:create",',
          "  limit: config.rateLimits.createOrder,",
          "  windowMs: 60_000,",
          "});",
        ].join("\n"),
      )
      .replace(
        'orders.post("/v1/orders", requireApiKey, async (req, res) => {',
        limitedPost,
      );
    if (!compact.includes(limitedPost) || !compact.includes("rateLimit({"))
      throw new Error("orders.ts no longer has the expected committed shape");
    writeFileSync(ordersPath, compact);
    // Carriers live in their own scratch project so they never count toward
    // the fictional repositories; the demo strips that project from lists.
    const scratch = join(home, "code", "demo-scripts");
    mkdirSync(scratch, { recursive: true });
    const carrierList = carriers(workspace.repos);
    const carrierIds = carrierList.map(
      (_carrier, index) =>
        `de${String(index + 1).padStart(6, "0")}-0000-4000-8000-000000000000`,
    );
    carrierList.forEach((carrier, index) => {
      writeClaudeSession(
        paths.claudeSessionsDir,
        scratch,
        carrierIds[index]!,
        [carrier.turn],
        now - 60 * 60_000,
        4_000,
      );
    });

    const install = new InstallService({ dataDir: paths.dataDir });
    await install.initialize();
    await install.recordSuccessfulProviders(["claude", "codex", "antigravity"]);
    writeFileSync(
      join(paths.dataDir, "onboarding.json"),
      JSON.stringify({ complete: true }),
    );
    server = await startYaServerProcess({
      label: "demo fixtures",
      standalone: { providerHostEnabled: false },
      profilePaths: paths,
      env: { ANTIGRAVITY_ACP_PATH: writeAgyStub(root) },
      startupDeadline: Date.now() + 60_000,
    });
    const base = server.baseUrl;
    const api = async (path: string, init?: RequestInit): Promise<Json> => {
      const response = await fetch(`${base}/api${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          "X-Yep-Anywhere": "true",
          ...(init?.headers ?? {}),
        },
      });
      if (!response.ok)
        throw new Error(`${init?.method ?? "GET"} ${path}: ${response.status}`);
      return (await response.json()) as Json;
    };
    for (const [key, session] of Object.entries(SESSIONS) as [
      keyof typeof SESSIONS,
      (typeof SESSIONS)[keyof typeof SESSIONS],
    ][])
      await api(`/sessions/${session.id}/metadata`, {
        method: "PUT",
        body: JSON.stringify({
          title: session.title,
          labels: SESSION_LABELS[key],
        }),
      });

    const realPid = (repo: RepoName) => toUrlProjectId(workspace.repos[repo]);
    const demoPid = (repo: RepoName) =>
      toUrlProjectId(`${DISPLAY_HOME}/code/${repo}`);
    const scratchPid = toUrlProjectId(scratch);
    const slug = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");

    // ---- reads -----------------------------------------------------------
    const staticPaths = [
      "/auth/status",
      "/onboarding",
      "/project-queue",
      "/project-templates/choices",
      "/providers/descriptors",
      "/providers/claude/subscription-usage",
      "/providers/claude/login",
      "/providers/codex/login",
      "/push/settings",
      "/push/subscriptions",
      "/settings",
      "/settings/browser-backup",
      "/settings/cli-installations/antigravity",
      "/settings/cli-installations/codex",
      "/settings/host-awake/status",
      "/status/workers",
      "/version",
      "/machine-control",
      "/connections",
      "/agent-auth-router/recovery",
      "/artifacts/vhosts/links",
      "/review/inbox",
      "/codex/updates",
      "/public-shares/status",
    ];
    const statics: Record<string, unknown> = {};
    for (const path of staticPaths) statics[path] = await api(path);
    const providerList = signIn(await api("/providers")) as Json;
    statics["/providers"] = providerList;
    for (const provider of (providerList.providers as Json[]) ?? [])
      statics[`/providers/${provider.name}`] = signIn(
        await api(`/providers/${provider.name}`),
      );
    // The capture host's own power readings are real machine data.
    const awake = statics["/settings/host-awake/status"] as Json;
    if (awake.status && typeof awake.status === "object") {
      const {
        batteryPercent: _battery,
        powerObservedAt: _observed,
        powerSource: _source,
        ...rest
      } = awake.status as Json;
      awake.status = { ...rest, hasInternalBattery: false };
    }
    // Report a released server: no source revision of the capturing checkout.
    // Omit capabilities backed by server-only sync or live worktree streams so
    // drafts stay in the browser and Source Control reads the fixture's static
    // untracked-files responses instead of waiting on passive worktree sockets.
    const OMITTED_DEMO_CAPABILITIES = new Set([
      "draft-sync-v1",
      "git-working-tree-sections",
      "git-working-tree-complete-scan",
    ]);
    const version = statics["/version"] as Json;
    statics["/version"] = {
      ...version,
      current: version.latest ?? version.current,
      installSource: "npm",
      sourceRevision: undefined,
      capabilities: ((version.capabilities as string[]) ?? []).filter(
        (name) => !OMITTED_DEMO_CAPABILITIES.has(name),
      ),
    };
    // Host facts: installation paths, the auth file and the host name belong
    // to the machine running this script, so present fictional ones.
    statics["/auth/status"] = {
      ...(statics["/auth/status"] as Json),
      authFilePath: `${DISPLAY_HOME}/.yep-anywhere/auth.json`,
    };
    for (const [family, version, args] of [
      ["codex", "codex-cli 0.174.0", []],
      ["antigravity", "1.5.25", ["acp"]],
    ] as const) {
      const command = `/usr/local/bin/${family === "antigravity" ? "agy" : family}`;
      statics[`/settings/cli-installations/${family}`] = {
        family,
        selection: null,
        managed: false,
        candidates: [
          {
            path: command,
            launch: { command, args },
            source: "PATH / local",
            version,
            watchPaths: [],
            selected: true,
            verification: "unverified",
          },
        ],
      };
    }
    const codexUpdates = statics["/codex/updates"] as Json;
    if (codexUpdates.status && typeof codexUpdates.status === "object")
      codexUpdates.status = {
        ...(codexUpdates.status as Json),
        installedPath: "/usr/local/lib/node_modules/@openai/codex/bin/codex",
      };
    const recovery = statics["/agent-auth-router/recovery"] as Json;
    if (typeof recovery.defaultPairingName === "string")
      recovery.defaultPairingName = "Yep Anywhere on alex-dev-mbp";
    statics["/public-shares/status"] = {
      ...(statics["/public-shares/status"] as Json),
      configured: true,
      remoteAccessEnabled: true,
      relayStatus: "waiting",
      relayUrl: RELAY_URL,
      relayUsername: RELAY_USER,
    };
    statics["/remote-access/config"] = {
      enabled: true,
      username: RELAY_USER,
      createdAt: "2026-11-02T10:00:00Z",
    };
    statics["/remote-access/relay"] = {
      relay: { url: RELAY_URL, username: RELAY_USER },
    };
    statics["/remote-access/relay/status"] = {
      status: "waiting",
      error: null,
      reconnectAttempts: 0,
    };
    statics["/remote-access/sessions"] = { sessions: [] };

    const notScratch = (item: Json) =>
      item.projectId !== scratchPid && item.id !== scratchPid;
    const projects = await api("/projects?summaryMode=retained");
    projects.projects = (projects.projects as Json[]).filter(notScratch);
    const sessionList = await api(
      "/sessions?summaryMode=retained&limit=500&includeArchived=true",
    );
    // Antigravity history reports no human-turn time, which would file the
    // recent conversations under Older; their last turns are human-initiated
    // (as the marketing screenshots also assume).
    sessionList.sessions = (sessionList.sessions as Json[])
      .filter(notScratch)
      .map((item) => {
        const provider = String(item.provider ?? "");
        const model =
          typeof item.model === "string" && item.model
            ? item.model
            : PROVIDER_MODELS[provider];
        return {
          ...item,
          ...(model ? { model } : {}),
          ...(provider === "antigravity" && !item.lastHumanTurnAt
            ? { lastHumanTurnAt: item.updatedAt, createdAt: item.updatedAt }
            : {}),
        };
      });
    sessionList.projects = (sessionList.projects as Json[]).filter(notScratch);
    const inbox = await api("/inbox?summaryMode=retained");
    const bossWorkers = new Set<string>(
      BOSS_WORKERS.map((key) => SESSIONS[key].id),
    );
    const inboxItems: Json[] = [];
    for (const [tier, items] of Object.entries(inbox))
      if (Array.isArray(items))
        for (const item of items as Json[])
          if (notScratch(item))
            inboxItems.push({
              ...item,
              tier,
              ...(bossWorkers.has(String(item.sessionId))
                ? { createdBySessionId: SESSIONS.supervisor.id }
                : {}),
            });

    const projectDetails: Record<string, unknown> = {};
    for (const repo of REPOS) {
      projectDetails[realPid(repo)] = {
        project: await api(`/projects/${realPid(repo)}`),
        app: await api(`/projects/${realPid(repo)}/app`),
      };
    }

    const sessionDetails: Record<string, unknown> = {};
    const pending: Record<string, Json> = {};
    for (const [key, session] of Object.entries(SESSIONS)) {
      const pid = realPid(session.repo);
      const detail = await api(
        `/projects/${pid}/sessions/${session.id}?tailCompactions=2&tailTurns=20`,
      );
      const metadata = await api(
        `/projects/${pid}/sessions/${session.id}/metadata`,
      );
      sessionDetails[session.id] = { detail, metadata };
      const toolName = PENDING_TOOL[key as keyof typeof SESSIONS];
      if (!toolName) continue;
      const messages = detail.messages as Json[];
      const tool = [...messages]
        .reverse()
        .flatMap((row) => {
          const content = (row.message as Json | undefined)?.content;
          return Array.isArray(content) ? (content as Json[]) : [];
        })
        .find((block) => block.type === "tool_use" && block.name === toolName);
      if (!tool) throw new Error(`No pending ${toolName} call in ${key}`);
      const {
        _structuredPatch: _patch,
        _diffHtml: _html,
        ...toolInput
      } = tool.input as Json;
      pending[session.id] = {
        id: tool.id,
        sessionId: session.id,
        type: "tool-approval",
        prompt: `Allow ${toolName}?`,
        toolName,
        toolInput,
        timestamp: new Date(now).toISOString(),
      };
    }

    // Scripts: messages after the carrier's opening user row. A carrier that
    // resolves a pending call also drops its restated call and points its
    // result at the original call id.
    const scripts: Record<string, { messages: Json[]; ids: string[] }> = {};
    for (const [index, carrier] of carrierList.entries()) {
      const id = carrierIds[index]!;
      const detail = await api(
        `/projects/${scratchPid}/sessions/${id}?tailCompactions=50&tailTurns=50`,
      );
      let messages = (detail.messages as Json[]).slice(1);
      let text = JSON.stringify(messages);
      if (carrier.resolves) {
        const restated = messages[0];
        const content = (restated?.message as Json | undefined)?.content as
          | Json[]
          | undefined;
        const carrierToolId = content?.find((b) => b.type === "tool_use")?.id;
        const originalToolId = pending[SESSIONS[carrier.resolves].id]?.id;
        if (
          typeof carrierToolId !== "string" ||
          typeof originalToolId !== "string"
        )
          throw new Error(`${carrier.name}: cannot map the resolved call`);
        messages = messages.slice(1);
        text = JSON.stringify(messages)
          .split(carrierToolId)
          .join(originalToolId);
        messages = JSON.parse(text) as Json[];
        if (carrier.denied) {
          const result = messages[0];
          if (!result) throw new Error(`${carrier.name}: no tool result`);
          delete result.toolUseResult;
          const block = ((result.message as Json).content as Json[])[0]!;
          block.is_error = true;
        }
      }
      const ids = new Set<string>();
      for (const message of messages) {
        delete message.cwd;
        delete message.sessionId;
        delete message.parentUuid;
        if (typeof message.uuid === "string") ids.add(message.uuid);
        const inner = message.message as Json | undefined;
        if (typeof inner?.id === "string") ids.add(inner.id);
        for (const block of (Array.isArray(inner?.content)
          ? inner.content
          : []) as Json[])
          if (block.type === "tool_use" && typeof block.id === "string")
            ids.add(block.id);
      }
      if (carrier.resolves)
        ids.delete(pending[SESSIONS[carrier.resolves].id]!.id as string);
      scripts[carrier.name] = { messages, ids: [...ids] };
    }

    // ---- Source Control --------------------------------------------------
    const git: Record<string, unknown> = {};
    for (const repo of REPOS) {
      const pid = realPid(repo);
      const status = await api(`/projects/${pid}/git?untracked=cache&fresh=1`);
      const diffs: Record<string, unknown> = {};
      const revisions: Record<string, unknown> = {};
      for (const file of (status.files as Json[]) ?? []) {
        const path = file.path as string;
        diffs[`${path}:${file.staged ? "staged" : "worktree"}`] = await api(
          `/projects/${pid}/git/diff`,
          {
            method: "POST",
            body: JSON.stringify({
              path,
              staged: file.staged,
              status: file.status,
              againstHead: true,
            }),
          },
        );
        revisions[path] = await api(
          `/projects/${pid}/git/file-revision?path=${encodeURIComponent(path)}`,
        );
      }
      const untracked: Record<string, Json> = {
        "": await api(`/projects/${pid}/git/untracked-files`),
      };
      for (const folder of (untracked[""]!.folders as Json[]) ?? []) {
        const folderPath = folder.path as string;
        untracked[folderPath] = await api(
          `/projects/${pid}/git/untracked-files?path=${encodeURIComponent(folderPath)}`,
        );
        for (const path of (untracked[folderPath]!.files as string[]) ?? []) {
          diffs[`${path}:worktree`] = await api(`/projects/${pid}/git/diff`, {
            method: "POST",
            body: JSON.stringify({
              path,
              staged: false,
              status: "?",
              againstHead: true,
            }),
          }).catch(() => undefined);
        }
      }
      // The file viewer behind transcript and Source Control file links.
      const repoPath = workspace.repos[repo];
      const listed = (args: string[]) =>
        execFileSync("git", ["-C", repoPath, "ls-files", ...args], {
          encoding: "utf8",
        })
          .split("\n")
          .filter(Boolean);
      const repoFiles = [
        ...new Set([
          ...listed([]),
          ...listed(["--others", "--exclude-standard"]),
        ]),
      ].sort();
      const files: Record<string, Json> = {};
      const folders: Record<string, Json> = {};
      for (const path of repoFiles) {
        files[path] = await api(
          `/projects/${pid}/files?${new URLSearchParams({ path, highlight: "true" })}`,
        );
        revisions[path] ??= await api(
          `/projects/${pid}/git/file-revision?path=${encodeURIComponent(path)}`,
        );
      }
      const directories = new Set([""]);
      for (const path of repoFiles) {
        const parts = path.split("/").slice(0, -1);
        for (let depth = 1; depth <= parts.length; depth++)
          directories.add(parts.slice(0, depth).join("/"));
      }
      for (const directory of directories)
        folders[directory] = await api(
          `/projects/${pid}/files/list?path=${encodeURIComponent(directory)}`,
        );
      git[pid] = {
        status,
        diffs,
        revisions,
        untracked,
        files,
        folders,
        projections: await api(`/projects/${pid}/git/file-projections`),
        comments: await api(`/projects/${pid}/review/comments`),
        submissions: await api(
          `/projects/${pid}/review/submissions?limit=1&includeSiteStates=1`,
        ),
      };
    }

    const projectBosses = bossRoster(
      (key) => demoPid(SESSIONS[key].repo) as UrlProjectId,
      now,
    );
    const baseFleet = fleetSnapshot({}, now);
    // Keep peer hosts non-navigable in the static demo (no dead example.com
    // external links) while local macbook-pro sessions open inside the demo.
    const fleet = {
      hosts: baseFleet.hosts.map(({ webTarget: _webTarget, ...host }) => host),
      peerItems: [
        ...baseFleet.needsAttention,
        ...baseFleet.active,
        ...baseFleet.recentActivity,
        ...baseFleet.unread8h,
        ...baseFleet.unread24h,
      ] as FleetInboxItem[],
    };

    const fixture = {
      generatedAt: now,
      projectIds: Object.fromEntries(
        REPOS.map((repo) => [repo, demoPid(repo)]),
      ),
      sessions: Object.fromEntries(
        Object.entries(SESSIONS).map(([key, session]) => [
          key,
          { id: session.id, repo: session.repo, provider: session.provider },
        ]),
      ),
      running: RUNNING.map((key) => SESSIONS[key].id),
      statics,
      projects,
      projectDetails,
      sessionList,
      inboxItems,
      sessionDetails,
      pending,
      scripts,
      git,
      projectBosses,
      fleet,
    };

    // ---- sanitize and gate -------------------------------------------------
    let text = JSON.stringify(fixture);
    for (const repo of REPOS)
      text = text.split(realPid(repo)).join(demoPid(repo));
    text = text
      .split(slug(home))
      .join(slug(DISPLAY_HOME))
      .split(encodeURIComponent(home))
      .join(encodeURIComponent(DISPLAY_HOME))
      .split(home)
      .join(DISPLAY_HOME);
    const forbidden = [
      root,
      slug(root),
      tmpdir(),
      "/private/var/",
      "private-var-folders",
      "/opt/homebrew",
      "/Applications/",
      "/.local/bin",
      userInfo().username,
      hostname(),
    ].filter((value) => value.length >= 4);
    const leaked = forbidden.filter((value) => text.includes(value));
    if (leaked.length && process.env.DEMO_FIXTURES_DEBUG)
      writeFileSync("/tmp/demo-fixtures-leak.json", text);
    if (leaked.length)
      throw new Error(
        `Refusing to write: fixture output contains ${leaked.map((v) => JSON.stringify(v)).join(", ")}`,
      );
    mkdirSync(join(clientRoot, "src", "demo", "fixtures"), { recursive: true });
    writeFileSync(OUT, `${JSON.stringify(JSON.parse(text), null, 1)}\n`);
    console.error(
      `[demo-fixtures] wrote ${OUT} (${Math.round(text.length / 1024)} KB)`,
    );
  } finally {
    if (server) await disposeYaServerProcess(server);
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
  process.exit(1);
});
