/**
 * Regenerates the marketing screenshots in site/public/screenshots from a
 * disposable, fixture-backed Yep Anywhere server (plan 202 step 5).
 *
 *   pnpm tsx scripts/capture-marketing-screenshots.ts [--only desktop,approval]
 *
 * The server, its data directory, HOME, provider stores and Git repositories
 * all live in one temporary directory that is removed afterwards. It never
 * reads or writes the developer's own YA data or provider transcripts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  chromium,
  type Browser,
  type Page,
  type Route,
} from "@playwright/test";
import {
  decodeJsonFrame,
  SERVER_CAPABILITIES,
  toUrlProjectId,
  type InboxItem,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { InstallService } from "../../server/src/services/InstallService.js";
import {
  disposeYaServerProcess,
  startYaServerProcess,
  type YaServerProcess,
} from "../e2e/support/ya-server-process.js";
import { emitCapturePreview, writeCapturePreview } from "./artifact-capture";
import { ensureColorEmojiFont } from "./emoji-font";
import {
  ANTIGRAVITY_MODEL,
  CLAUDE_MODEL,
  CODEX_MODEL,
  type MarketingWorkspace,
  SESSION_LABELS,
  SESSIONS,
  seedMarketingWorkspace,
  writeAgyStub,
} from "./marketing-fixtures";
import {
  bossRoster,
  fleetSnapshot,
  ROUTER_ID,
  routerConnections,
  routerDashboard,
} from "./marketing-live-state";

const clientRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(clientRoot, "..", "..");
const defaultOut = join(repoRoot, "site", "public", "screenshots");
const failureDir = join(
  repoRoot,
  ".artifacts",
  "marketing-screenshots",
  "failed",
);

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

type SessionKey = keyof typeof SESSIONS;

interface ShotContext {
  page: Page;
  base: string;
  workspace: MarketingWorkspace;
  projectId: (repo: keyof MarketingWorkspace["repos"]) => string;
  sessionUrl: (key: SessionKey) => string;
}

interface Shot {
  name: string;
  viewport: { width: number; height: number };
  /** Live state only this shot shows; other shots keep a lone server. */
  extra?: "fleet" | "router";
  run: (context: ShotContext) => Promise<void>;
}

const help = `Usage: pnpm tsx scripts/capture-marketing-screenshots.ts [options]

Boots a disposable fixture-backed YA server with fictional projects and
writes the marketing screenshots to site/public/screenshots.

  --only <names>        Comma-separated shot names (default: all)
  --out <directory>     Output directory (default: site/public/screenshots)
  --client-dist <dir>   Reuse a client bundle built with the overlay
                        suppressions instead of building one
  --keep                Keep the temporary workspace for inspection
  --no-optimize         Skip pngquant even when it is installed
  -h, --help            Show this help

Shots: ${"" /* filled below */}`;

// ---------------------------------------------------------------------------
// Overlays: deterministic live state the fixture server cannot produce alone
// ---------------------------------------------------------------------------

const PENDING: Partial<Record<SessionKey, { toolName: string }>> = {
  webhookFlake: { toolName: "Edit" },
  nodeUpgrade: { toolName: "Bash" },
};
const RUNNING: SessionKey[] = ["dashboardPerf", "exportApi", "exportDialog"];
const RELAY_URL = "wss://relay.yepanywhere.com/ws";
const RELAY_USER = "alex-dev";

/** The pending tool_use the transcript ends with, as an approval request. */
async function pendingRequest(
  base: string,
  projectId: string,
  key: SessionKey,
): Promise<Record<string, unknown> | undefined> {
  const pending = PENDING[key];
  if (!pending) return undefined;
  const response = await fetch(
    `${base}/api/projects/${projectId}/sessions/${SESSIONS[key].id}`,
    { headers: { "X-Yep-Anywhere": "true" } },
  );
  const body = (await response.json()) as {
    messages?: Array<{ message?: { content?: unknown } }>;
  };
  for (const row of [...(body.messages ?? [])].reverse()) {
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    const tool = content.find(
      (block: { type?: string; name?: string }) =>
        block?.type === "tool_use" && block.name === pending.toolName,
    ) as { id: string; name: string; input: unknown } | undefined;
    if (tool)
      return {
        id: tool.id,
        sessionId: SESSIONS[key].id,
        type: "tool-approval",
        prompt: `Allow ${tool.name}?`,
        toolName: tool.name,
        toolInput: tool.input,
        timestamp: new Date().toISOString(),
      };
  }
  throw new Error(`No pending ${pending.toolName} call in ${key}`);
}

/** The fictional home the captures show; the fixture's real root is a temp dir. */
const DISPLAY_HOME = "/Users/alex-dev";
/** Providers the captures present as installed and signed in. */
const SHOWN_PROVIDERS = new Set(["claude", "codex", "antigravity"]);
const PROVIDER_MODELS: Record<string, string> = {
  claude: CLAUDE_MODEL,
  codex: CODEX_MODEL,
  antigravity: ANTIGRAVITY_MODEL,
};

type Json = Record<string, unknown>;

/**
 * Applies `edit` to the JSON text of a local WebSocket frame: a text frame,
 * a 0x01 UTF-8 JSON frame or a 0x03 gzip JSON frame (shared binary-framing).
 * Other binary frames pass through unchanged.
 */
function editFrame(
  message: string | Buffer,
  edit: (text: string) => string,
): string | Buffer {
  if (typeof message === "string") return edit(message);
  const format = message[0];
  const payload = message.subarray(1);
  if (format === 0x01)
    return Buffer.concat([
      message.subarray(0, 1),
      Buffer.from(edit(payload.toString("utf8"))),
    ]);
  if (format === 0x03)
    return Buffer.concat([
      message.subarray(0, 1),
      gzipSync(edit(gunzipSync(payload).toString("utf8"))),
    ]);
  return message;
}

function frameText(message: string | Buffer): string {
  let text = "";
  editFrame(message, (value) => (text = value));
  return text || String(message);
}

// The isolated HOME has no provider logins; present the three providers
// the fixture uses as signed in with their live catalogs.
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

async function installOverlays(
  page: Page,
  options: {
    base: string;
    home: string;
    projectIdFor: (key: SessionKey) => UrlProjectId;
    extra: Shot["extra"];
    /** Collects how the real fixture path would have reached the page. */
    leaks: Set<string>;
  },
): Promise<void> {
  const { base, home, projectIdFor, extra, leaks } = options;
  // Paths read as ~/code/<repo> under a fictional home, in both directions,
  // so relative tool paths and the UI's home shortening stay consistent.
  const toDisplay = (text: string) => text.split(home).join(DISPLAY_HOME);
  const toReal = (text: string) =>
    text
      .split(encodeURIComponent(DISPLAY_HOME))
      .join(encodeURIComponent(home))
      .split(DISPLAY_HOME)
      .join(home);
  const requests = new Map<string, Json>();
  for (const key of Object.keys(PENDING) as SessionKey[]) {
    const request = await pendingRequest(base, projectIdFor(key), key);
    if (request)
      requests.set(
        SESSIONS[key].id,
        JSON.parse(toDisplay(JSON.stringify(request))) as Json,
      );
  }
  const live = new Map<string, "waiting-input" | "in-turn">();
  for (const id of requests.keys()) live.set(id, "waiting-input");
  for (const key of RUNNING) live.set(SESSIONS[key].id, "in-turn");
  const providerOf = new Map<string, string>(
    Object.values(SESSIONS).map((session) => [session.id, session.provider]),
  );

  const answer = async (
    route: Route,
    edit?: (body: Json) => Json | undefined,
  ): Promise<void> => {
    const request = route.request();
    const postData = request.postData();
    const response = await route.fetch({
      url: toReal(request.url()),
      ...(postData ? { postData: toReal(postData) } : {}),
    });
    const type = response.headers()["content-type"] ?? "";
    // New Session bootstraps its reads as one event stream of JSON frames.
    if (type.includes("event-stream"))
      return route.fulfill({
        response,
        body: toDisplay(await response.text()).replace(
          /^data: (.*)$/gm,
          (_line, data: string) => {
            const frame = JSON.parse(data) as Json;
            if (frame.part === "provider" && frame.status === 200)
              frame.body = signIn(frame.body);
            return `data: ${JSON.stringify(frame)}`;
          },
        ),
      });
    if (!type.includes("json")) return route.fulfill({ response });
    let body = JSON.parse(toDisplay(await response.text())) as Json;
    if (edit && response.ok()) body = edit(body) ?? body;
    await route.fulfill({ response, json: body });
  };

  // Registered first, so it only answers what the specific overlays decline.
  await page.route(/\/api\//, (route) => answer(route));

  await page.route(
    /\/api\/projects\/[^/]+\/sessions\/[^/?]+(?:\/metadata)?(?:\?|$)/,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const id = /\/sessions\/([^/?]+)/.exec(route.request().url())?.[1] ?? "";
      const state = live.get(id);
      if (!state) return route.fallback();
      const ownership = { owner: "self", processId: `marketing-${id}` };
      await answer(route, (body) => ({
        ...body,
        ...(body.session
          ? { session: { ...(body.session as Json), ownership } }
          : {}),
        ownership,
        processState: state,
        ...(requests.has(id) ? { pendingInputRequest: requests.get(id) } : {}),
      }));
    },
  );

  // Every socket: live events such as file changes carry paths too.
  await page.routeWebSocket(/./, (socket) => {
    const upstream = socket.connectToServer();
    upstream.onMessage((message) => {
      const out = editFrame(message as string | Buffer, toDisplay);
      // Checked here: page "websocket" events report the upstream frames.
      const text = frameText(out);
      const at = text.indexOf(home);
      if (at >= 0)
        leaks.add(
          `websocket frame …${text.slice(Math.max(0, at - 80), at).replace(/\s+/g, " ")}<home>…`,
        );
      socket.send(out);
    });
    socket.onMessage((message) => {
      const request = (
        typeof message === "string"
          ? JSON.parse(message)
          : decodeJsonFrame(message as Buffer)
      ) as {
        type?: string;
        channel?: string;
        sessionId?: string;
        subscriptionId?: string;
      };
      const state = request.sessionId && live.get(request.sessionId);
      if (
        request.type === "subscribe" &&
        request.channel === "session" &&
        request.sessionId &&
        state
      ) {
        socket.send(
          JSON.stringify({
            type: "event",
            subscriptionId: request.subscriptionId,
            eventType: "connected",
            eventId: "marketing-0",
            data: {
              sessionId: request.sessionId,
              processId: `marketing-${request.sessionId}`,
              state,
              permissionMode: "default",
              modeVersion: 1,
              deferredMessages: [],
              ...(requests.has(request.sessionId)
                ? { request: requests.get(request.sessionId) }
                : {}),
            },
          }),
        );
        return;
      }
      upstream.send(editFrame(message as string | Buffer, toReal));
    });
  });

  // Session lists and the inbox report the same live state as the reads,
  // and the model settings a server records for sessions it launched.
  const decorate = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(decorate);
    if (!value || typeof value !== "object") return value;
    const record = Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, decorate(entry)]),
    );
    const id = (record.sessionId ?? record.id) as string | undefined;
    if (!id || !("projectId" in record)) return record;
    const provider = providerOf.get(id);
    const state = live.get(id);
    return {
      ...record,
      // Antigravity history reports no human-turn time, and dates creation by
      // the file the fixture just wrote; its last turn is human.
      ...(provider === "antigravity" &&
      !record.lastHumanTurnAt &&
      typeof record.updatedAt === "string"
        ? { lastHumanTurnAt: record.updatedAt, createdAt: record.updatedAt }
        : {}),
      ...("id" in record && provider && !record.model
        ? { model: PROVIDER_MODELS[provider] }
        : {}),
      ...("sessionId" in record && provider
        ? { modelConfig: { provider, model: PROVIDER_MODELS[provider] } }
        : {}),
      ...(state
        ? {
            activity: state,
            ownership: { owner: "self", processId: `marketing-${id}` },
            ...(state === "waiting-input"
              ? { pendingInputType: "tool-approval" }
              : {}),
          }
        : {}),
    };
  };
  const tierOf = (item: { sessionId: string }) => {
    const state = live.get(item.sessionId);
    return state === "waiting-input"
      ? "needsAttention"
      : state === "in-turn"
        ? "active"
        : undefined;
  };
  /** Moves live sessions to the Inbox tier their overlaid state belongs in. */
  const byTier = (body: Json): Record<string, InboxItem[]> => {
    const tiers = [
      "needsAttention",
      "active",
      "recentActivity",
      "unread8h",
      "unread24h",
    ];
    const rows = body as Record<string, InboxItem[]>;
    const items = tiers.flatMap((tier) => rows[tier] ?? []);
    for (const tier of tiers)
      rows[tier] = (rows[tier] ?? []).filter((item) => !tierOf(item));
    for (const item of items) {
      const tier = tierOf(item);
      if (tier) rows[tier]?.push(item);
    }
    return rows;
  };
  await page.route(
    /\/api\/(?:inbox|sessions|projects\/[^/]+\/sessions)(?:\?|$)/,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const inbox = /\/api\/inbox/.test(route.request().url());
      await answer(route, (raw) => {
        const body = decorate(raw) as Json;
        return inbox ? byTier(body) : body;
      });
    },
  );

  await page.route(/\/api\/providers(?:\/[^/?]+)?(?:\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await answer(route, (body) => signIn(body) as Json);
  });

  // The capture host's own power readings are real machine data.
  await page.route(/\/api\/settings\/host-awake\/status/, (route) =>
    answer(route, (body) => {
      const status = body.status as Json | undefined;
      if (!status) return body;
      const {
        batteryPercent: _battery,
        powerObservedAt: _observed,
        powerSource: _source,
        ...rest
      } = status;
      return { ...body, status: { ...rest, hasInternalBattery: false } };
    }),
  );
  await page.route(/\/api\/public-shares\/status/, (route) =>
    answer(route, (body) => ({
      ...body,
      configured: true,
      remoteAccessEnabled: true,
      relayStatus: "waiting",
      relayUrl: RELAY_URL,
      relayUsername: RELAY_USER,
    })),
  );

  await page.route(/\/api\/project-bosses(?:\?|$)/, (route) =>
    route.fulfill({ json: bossRoster(projectIdFor, Date.now()) }),
  );
  await page.route(/\/api\/processes(?:\?|$)/, (route) =>
    answer(route, (body) => ({
      ...body,
      processes: (Object.keys(SESSIONS) as SessionKey[]).flatMap((key) => {
        const session = SESSIONS[key];
        const state = live.get(session.id);
        if (!state) return [];
        return {
          id: `marketing-${session.id}`,
          sessionId: session.id,
          projectId: projectIdFor(key),
          projectPath: `${DISPLAY_HOME}/code/${session.repo}`,
          projectName: session.repo,
          state,
          startedAt: new Date(Date.now() - 300_000).toISOString(),
          queueDepth: 0,
          sessionTitle: session.title,
          provider: session.provider,
          model: PROVIDER_MODELS[session.provider],
        };
      }),
    })),
  );

  /** The server's Inbox, once a refresh in progress lists every live session. */
  const completeInbox = async (): Promise<Json> => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const response = await fetch(`${base}/api/inbox`, {
        headers: { "X-Yep-Anywhere": "true" },
      });
      const text = toDisplay(await response.text());
      if ([...live.keys()].every((id) => text.includes(id)))
        return JSON.parse(text) as Json;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("The Inbox never listed every live session");
  };

  if (extra === "fleet") {
    // The fleet routes answer only an owner who signed in.
    await page.route(/\/api\/auth\/status(?:\?|$)/, (route) =>
      answer(route, (body) => ({
        ...body,
        enabled: true,
        authenticated: true,
        setupRequired: false,
        disabledByEnv: false,
      })),
    );
    await page.route(
      /\/api\/fleet\/(?:inbox|events)(?:\?|$)/,
      async (route) => {
        const local = byTier(decorate(await completeInbox()) as Json);
        const snapshot = fleetSnapshot(local, Date.now());
        if (route.request().url().includes("/fleet/inbox"))
          return route.fulfill({ json: snapshot });
        await route.fulfill({
          contentType: "text/event-stream",
          body: `event: fleet-snapshot\ndata: ${JSON.stringify({ type: "fleet-snapshot", snapshot })}\n\n`,
        });
      },
    );
  }

  if (extra === "router") {
    await page.route(/\/api\/version(?:\?|$)/, (route) =>
      answer(route, (body) => ({
        ...body,
        capabilities: [
          ...new Set([
            ...((body.capabilities as string[] | undefined) ?? []),
            SERVER_CAPABILITIES.agentAuthRouter.name,
            SERVER_CAPABILITIES.agentAuthRouterRecovery.name,
            SERVER_CAPABILITIES.agentAuthRouterMulti.name,
            SERVER_CAPABILITIES.agentAuthRouterDashboard.name,
          ]),
        ],
      })),
    );
    await page.route(/\/api\/agent-auth-router\//, (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/connections/recovery"))
        return route.fulfill({ json: routerConnections(Date.now()) });
      if (pathname.endsWith(`/connections/${ROUTER_ID}/dashboard/stream`))
        return route.fulfill({
          contentType: "text/event-stream",
          body: `event: snapshot\ndata: ${JSON.stringify(routerDashboard(Date.now()))}\n\n`,
        });
      return route.fallback();
    });
  }

  await page.route(/\/api\/remote-access\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") return route.fallback();
    const json = path.endsWith("/remote-access/config")
      ? {
          enabled: true,
          configured: true,
          relayEnabled: true,
          username: RELAY_USER,
        }
      : path.endsWith("/remote-access/relay")
        ? { enabled: true, relay: { url: RELAY_URL, username: RELAY_USER } }
        : path.endsWith("/remote-access/relay/status")
          ? { status: "waiting", error: null, reconnectAttempts: 0 }
          : path.endsWith("/remote-access/sessions")
            ? { sessions: [] }
            : undefined;
    if (!json) return route.fallback();
    await route.fulfill({ json });
  });
}

// ---------------------------------------------------------------------------
// Shots
// ---------------------------------------------------------------------------

async function settle(page: Page, ms = 600): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(ms);
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
}

async function openGitDiff(
  { page, base, projectId }: ShotContext,
  repo: keyof MarketingWorkspace["repos"],
  file: string,
  ready: string,
): Promise<void> {
  await page.goto(
    `${base}/git-status?projectId=${encodeURIComponent(projectId(repo))}`,
  );
  const row = page.getByText(file, { exact: true }).first();
  await row.waitFor({ timeout: 30_000 });
  await row.click();
  // Leave no hover or focus affordance on the clicked row.
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await page.getByText(ready).first().waitFor({ timeout: 30_000 });
  // Highlighted context can arrive after the first diff paint.
  await page.waitForTimeout(2_000);
}

async function openSession(
  context: ShotContext,
  key: SessionKey,
  ready: string,
): Promise<void> {
  await context.page.goto(context.sessionUrl(key));
  await context.page
    .locator("[data-message-list]")
    .getByText(ready)
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
}

async function openFleetInbox({ page, base }: ShotContext): Promise<void> {
  await page.goto(`${base}/inbox?scope=fleet`);
  await page
    .getByText("Build the passkey settings screen")
    .first()
    .waitFor({ timeout: 30_000 });
}

/** The supervisor's transcript with its worker list open. */
async function openBossSession(context: ShotContext): Promise<void> {
  await openSession(context, "supervisor", "Nothing needs you right now");
  await context.page.getByRole("button", { name: /^Boss of/ }).click();
  await context.page
    .getByRole("region", { name: "Boss of" })
    .getByText(SESSIONS.exportReview.title)
    .first()
    .waitFor();
}

const shots: Shot[] = [
  {
    name: "desktop",
    viewport: DESKTOP,
    run: async (context) => {
      await openSession(context, "rateLimit", "Rate limiting is live");
    },
  },
  {
    name: "desktop-diff",
    viewport: DESKTOP,
    run: (context) =>
      openGitDiff(context, "acme-api", "orders.ts", "createOrderLimit"),
  },
  {
    name: "desktop-remote-access",
    viewport: DESKTOP,
    run: async ({ page, base }) => {
      await page.goto(`${base}/settings/remote`);
      await page.waitForFunction(
        (user) =>
          [...document.querySelectorAll("input")].some(
            (input) => input.value === user,
          ),
        RELAY_USER,
        { timeout: 30_000 },
      );
      // Start the pane at the Remote Access section itself.
      await page
        .getByText("Connect securely to your server")
        .first()
        .evaluate((element) => {
          const heading = element.previousElementSibling ?? element;
          heading.scrollIntoView({ block: "start" });
          let scroller = heading.parentElement;
          while (scroller && scroller.scrollHeight <= scroller.clientHeight)
            scroller = scroller.parentElement;
          scroller?.scrollBy(0, -6);
        });
    },
  },
  {
    name: "desktop-fleet-inbox",
    viewport: DESKTOP,
    extra: "fleet",
    run: openFleetInbox,
  },
  {
    name: "desktop-agent-coordination",
    viewport: DESKTOP,
    run: async (context) => {
      // Open the boss's sidebar folder too, so both views of its roster show.
      await context.page.addInitScript(
        (boss) =>
          localStorage.setItem(
            "yep-anywhere-sidebar-section-expansion",
            JSON.stringify({ collapsedGroups: [`under-boss:${boss}`] }),
          ),
        SESSIONS.supervisor.id,
      );
      await openBossSession(context);
    },
  },
  {
    name: "desktop-account-quota",
    viewport: DESKTOP,
    extra: "router",
    run: async ({ page, base }) => {
      await page.goto(`${base}/routers`);
      await page
        .getByText("alex@example.com")
        .first()
        .waitFor({ timeout: 30_000 });
    },
  },
  {
    name: "mobile-fleet-inbox",
    viewport: PHONE,
    extra: "fleet",
    run: openFleetInbox,
  },
  {
    name: "mobile-agent-coordination",
    viewport: PHONE,
    run: openBossSession,
  },
  {
    name: "mobile-approve-edit",
    viewport: PHONE,
    run: async (context) => {
      await openSession(context, "webhookFlake", "Found it");
    },
  },
  {
    name: "mobile-completed-session",
    viewport: PHONE,
    run: async (context) => {
      await openSession(context, "settingsForms", "now uses");
    },
  },
  {
    name: "mobile-diff",
    viewport: PHONE,
    // Short lines: the phone diff scrolls long lines sideways.
    run: (context) =>
      openGitDiff(context, "mobile-kit", "loadImage.ts", "openCache"),
  },
  {
    name: "session-view",
    viewport: PHONE,
    run: async (context) => {
      await openSession(context, "checkoutSmoke", "Passes locally");
    },
  },
  {
    name: "conversation",
    viewport: PHONE,
    run: async (context) => {
      await openSession(context, "imageCache", "configured per screen");
    },
  },
  {
    name: "approval",
    viewport: PHONE,
    run: async (context) => {
      await openSession(context, "nodeUpgrade", "Dependencies reinstalled");
    },
  },
  {
    name: "navigation",
    viewport: PHONE,
    run: async ({ page, base }) => {
      await page.goto(`${base}/inbox`);
      await page
        .getByText(SESSIONS.webhookFlake.title)
        .first()
        .waitFor({ timeout: 30_000 });
    },
  },
  {
    name: "new-session",
    viewport: PHONE,
    run: async ({ page, base, projectId }) => {
      await page.goto(
        `${base}/new-session?projectId=${encodeURIComponent(projectId("acme-api"))}`,
      );
      await page
        .getByText("Models updated")
        .first()
        .waitFor({ timeout: 30_000 });
      // Open the provider picker: the shot is about the choice of agents.
      await page.locator('[class*="_providerTrigger_"]').first().click();
      await page
        .getByText("Google", { exact: true })
        .first()
        .waitFor({ timeout: 10_000 });
    },
  },
];

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function buildClient(outDir: string): void {
  const env = {
    ...process.env,
    VITE_DISABLE_ONBOARDING: "true",
    VITE_DISABLE_CLI_UPDATE_NOTIFICATIONS: "true",
  };
  console.error("[marketing] building shared package and client bundle…");
  execFileSync("pnpm", ["--filter", "@yep-anywhere/shared", "build"], {
    cwd: repoRoot,
    stdio: ["ignore", "ignore", "inherit"],
  });
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@yep-anywhere/client",
      "exec",
      "vite",
      "build",
      "--outDir",
      outDir,
      "--emptyOutDir",
      "--logLevel",
      "error",
    ],
    { cwd: repoRoot, env, stdio: ["ignore", "ignore", "inherit"] },
  );
}

function optimizePng(path: string): void {
  // Lossy palette quantization keeps the 2x captures small; UI art has few
  // colors, so quality 85-98 is visually indistinguishable.
  const result = spawnSync(
    "pngquant",
    [
      "--force",
      "--skip-if-larger",
      "--quality=85-98",
      "--speed=1",
      "--ext",
      ".png",
      path,
    ],
    { stdio: "ignore" },
  );
  if (result.error || (result.status !== 0 && result.status !== 99))
    console.error(`[marketing] pngquant skipped for ${path}`);
}

function hasPngquant(): boolean {
  return !spawnSync("pngquant", ["--version"], { stdio: "ignore" }).error;
}

/**
 * Runs in the page. The brand wordmark's stack starts with macOS and Windows
 * serifs, and Linux draws the model glyphs (such as Opus's half circle) at a
 * fraction of their size. Where the host has the free equivalents, use them;
 * elsewhere `local()` matches nothing and the app's own stacks apply.
 */
function substituteFonts(): void {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    @font-face {
      font-family: "Palatino Linotype";
      font-weight: 400 700;
      src: local("P052 Bold"), local("P052-Bold");
    }
    ${[400, 500, 700]
      .map(
        (weight) => `@font-face {
      font-family: "YA Inter";
      font-weight: ${weight};
      src: local("DejaVu Sans");
      unicode-range: U+25A0-25FF;
    }`,
      )
      .join("\n")}`);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

async function capture(
  browser: Browser,
  server: YaServerProcess,
  workspace: MarketingWorkspace,
  shot: Shot,
  out: string,
): Promise<string> {
  const projectId = (repo: keyof MarketingWorkspace["repos"]) =>
    toUrlProjectId(workspace.repos[repo]);
  const projectIdFor = (key: SessionKey) => projectId(SESSIONS[key].repo);
  const phone = shot.viewport.width < 600;
  const context = await browser.newContext({
    viewport: shot.viewport,
    deviceScaleFactor: 2,
    colorScheme: "dark",
    isMobile: phone,
    hasTouch: phone,
    reducedMotion: "reduce",
    serviceWorkers: "block",
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  });
  try {
    await context.addInitScript(() => {
      localStorage.setItem("yep-anywhere-theme", "dark");
      // Show every tool row rather than the collapsed activity summary.
      localStorage.setItem("yep-anywhere-conversation-view-enabled", "false");
      // The app's bundled fonts, so captures do not depend on the host's.
      localStorage.setItem("yep-anywhere-output-ui-font", "inter");
      localStorage.setItem("yep-anywhere-output-prose-font", "inter");
      localStorage.setItem("yep-anywhere-output-fixed-font", "ibm-plex-mono");
    });
    await context.addInitScript(substituteFonts);
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("pageerror", (error) =>
      problems.push(`pageerror: ${error.message}`),
    );
    page.on("console", (message) => {
      if (message.type() === "error")
        problems.push(`console: ${message.text()}`);
    });
    const home = dirname(dirname(workspace.repos["acme-api"]));
    const leaks = new Set<string>();
    page.on("response", async (response) => {
      if (!response.url().includes("/api/")) return;
      if (response.status() >= 400)
        problems.push(`HTTP ${response.status()} ${response.url()}`);
      const body = await response.text().catch(() => "");
      if (body.includes(home)) leaks.add(new URL(response.url()).pathname);
    });
    await installOverlays(page, {
      base: server.baseUrl,
      home,
      projectIdFor,
      extra: shot.extra,
      leaks,
    });
    try {
      await shot.run({
        page,
        base: server.baseUrl,
        workspace,
        projectId,
        sessionUrl: (key) =>
          `${server.baseUrl}/projects/${projectIdFor(key)}/sessions/${SESSIONS[key].id}`,
      });
    } catch (error) {
      // Keep what the page showed, outside the published directory.
      const evidence = join(failureDir, `${shot.name}.png`);
      mkdirSync(failureDir, { recursive: true });
      await page.screenshot({ path: evidence }).catch(() => {});
      throw new Error(
        `${(error as Error).message.split("\n")[0]} (page: ${relative(repoRoot, evidence)}; ${problems.slice(0, 3).join("; ")})`,
      );
    }
    await settle(page);
    const banner = page.getByText(/Server changed|update available/i);
    if (await banner.count())
      throw new Error(
        `${shot.name}: a stale-runtime or update banner is visible`,
      );
    const png = await page.screenshot({
      animations: "disabled",
      caret: "hide",
    });
    // Privacy gate: the real temporary path must never reach a capture, so
    // nothing is written when any response carried it.
    if (leaks.size)
      throw new Error(
        `${shot.name}: fixture path reached the page via ${[...leaks].join(", ")}`,
      );
    const path = join(out, `${shot.name}.png`);
    writeFileSync(path, png);
    if (problems.length)
      console.error(
        `[marketing] ${shot.name} warnings:\n  ${problems.join("\n  ")}`,
      );
    return path;
  } finally {
    // A long-poll can still be in flight; its route must not outlive the page.
    for (const page of context.pages())
      await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      only: { type: "string" },
      out: { type: "string" },
      "client-dist": { type: "string" },
      keep: { type: "boolean", default: false },
      hold: { type: "boolean", default: false },
      "no-optimize": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(`${help}${shots.map((shot) => shot.name).join(", ")}`);
    return;
  }
  const only = values.only?.split(",").map((name) => name.trim());
  const unknown = only?.filter((name) => !shots.some((s) => s.name === name));
  if (unknown?.length)
    throw new Error(`Unknown shot(s): ${unknown.join(", ")}`);
  const selected = shots.filter((shot) => !only || only.includes(shot.name));
  const out = resolve(values.out ?? defaultOut);
  mkdirSync(out, { recursive: true });

  // realpath: macOS tmpdir is a symlink, and project paths must match the
  // HOME the server sees so they display as ~/code/<repo>.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ya-marketing-")));
  let server: YaServerProcess | undefined;
  let browser: Browser | undefined;
  let cleaning: Promise<void> | undefined;
  // Idempotent, and reachable from Ctrl-C and stray rejections, so the
  // detached server and the temporary workspace never outlive the run.
  const cleanup = () =>
    (cleaning ??= (async () => {
      await browser?.close().catch(() => {});
      if (server) await disposeYaServerProcess(server);
      if (values.keep) console.error(`[marketing] kept workspace at ${root}`);
      else rmSync(root, { recursive: true, force: true });
    })());
  let stop: () => void = () => {};
  const stopped = new Promise<void>((done) => {
    stop = done;
  });
  const abort = (reason: unknown) => {
    console.error("[marketing] stopping:", reason);
    process.exitCode = 1;
    stop();
    void cleanup().finally(() => process.exit());
  };
  process.once("SIGINT", () => (values.hold ? stop() : abort("SIGINT")));
  process.once("SIGTERM", () => abort("SIGTERM"));
  process.on("unhandledRejection", abort);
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
    const workspace = seedMarketingWorkspace({
      home,
      claudeSessionsDir: paths.claudeSessionsDir,
      codexSessionsDir: paths.codexSessionsDir,
      antigravityStore: join(home, ".gemini", "antigravity-cli"),
      now: Date.now(),
    });
    const install = new InstallService({ dataDir: paths.dataDir });
    await install.initialize();
    await install.recordSuccessfulProviders(["claude", "codex", "antigravity"]);
    writeFileSync(
      join(paths.dataDir, "onboarding.json"),
      JSON.stringify({ complete: true }),
    );

    const clientDist = values["client-dist"]
      ? resolve(values["client-dist"])
      : join(root, "client-dist");
    if (!values["client-dist"]) buildClient(clientDist);

    server = await startYaServerProcess({
      label: "marketing screenshots",
      standalone: { providerHostEnabled: false },
      profilePaths: paths,
      clientDist,
      env: { ANTIGRAVITY_ACP_PATH: writeAgyStub(root) },
      startupDeadline: Date.now() + 60_000,
    });
    console.error(`[marketing] fixture server at ${server.baseUrl}`);
    // Short user-chosen titles and role labels, set through the ordinary rename route.
    for (const key of Object.keys(SESSIONS) as SessionKey[]) {
      const session = SESSIONS[key];
      const labels = SESSION_LABELS[key];
      const response = await fetch(
        `${server.baseUrl}/api/sessions/${session.id}/metadata`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-Yep-Anywhere": "true",
          },
          body: JSON.stringify({ title: session.title, labels }),
        },
      );
      if (!response.ok)
        throw new Error(`Renaming ${session.id}: HTTP ${response.status}`);
    }
    if (values.hold) {
      console.error("[marketing] holding; press Ctrl-C to stop");
      await stopped;
      return;
    }

    const font = await ensureColorEmojiFont();
    if (font.status === "unavailable")
      console.error(`[marketing] emoji font unavailable: ${font.detail}`);
    browser = await chromium.launch({ chromiumSandbox: true });
    const optimize = !values["no-optimize"] && hasPngquant();
    const written = [];
    const failures: string[] = [];
    for (const shot of selected) {
      let path: string;
      try {
        path = await capture(browser, server, workspace, shot, out);
      } catch (error) {
        failures.push(`${shot.name}: ${(error as Error).message}`);
        continue;
      }
      if (optimize) optimizePng(path);
      written.push({
        name: shot.name,
        width: shot.viewport.width * 2,
        height: shot.viewport.height * 2,
        path,
      });
      console.error(
        `[marketing] ${relative(repoRoot, path)} ${Math.round(statSync(path).size / 1024)} KB`,
      );
    }
    if (failures.length) {
      process.exitCode = 1;
      console.error(`[marketing] failed:\n  ${failures.join("\n  ")}`);
    }
    if (!written.length) return;
    const previewDir = join(
      repoRoot,
      ".artifacts",
      "marketing-screenshots",
      new Date().toISOString().replace(/[:.]/g, "-"),
    );
    emitCapturePreview(
      await writeCapturePreview({
        input: "scripts/capture-marketing-screenshots.ts",
        out: previewDir,
        screenshots: written,
      }),
    );
  } finally {
    await cleanup();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
  process.exit(1);
});
