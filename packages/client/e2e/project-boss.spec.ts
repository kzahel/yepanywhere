import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { resolveClaudeSdkNativeExecutable } from "../../server/src/sdk/providers/claude-executable.js";
import { InstallService } from "../../server/src/services/InstallService.js";
import {
  PROJECT_BOSS_JOINED_TEXT,
  toUrlProjectId,
} from "../../shared/src/index.js";
import { recordUiCapture } from "./support/ui-capture.js";
import {
  disposeYaServerProcess,
  startYaServerProcess,
  type YaServerProcess,
} from "./support/ya-server-process.js";

const nativeCli = resolveClaudeSdkNativeExecutable();
// Owns server and native CLI startup, six short provider turns and a quiet time.
test.setTimeout(150_000);
test.skip(!nativeCli, "Requires the pinned native Claude CLI");

const LOGIN = "Fix the login redirect loop";
const QUERY = "Speed up the session list query";
const NOTES = "Write the release notes";
const TIDY = "Tidy the changelog";
const desktop = { width: 1200, height: 600 };
const phone = { width: 375, height: 812 };

/**
 * A model endpoint that keeps what it was sent and answers every request with
 * the REPLY[…] its last message asks for, or a word.
 */
async function startModel() {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!req.url?.includes("/messages") || req.url.includes("count_tokens")) {
      res.setHeader("Content-Type", "application/json");
      res.end(req.url?.includes("count_tokens") ? '{"input_tokens":9}' : "{}");
      return;
    }
    requests.push(body);
    const asked = JSON.stringify(JSON.parse(body).messages?.at(-1) ?? "");
    const reply = /REPLY\[(.*?)\]/.exec(asked)?.[1] ?? "On it.";
    res.setHeader("Content-Type", "text/event-stream");
    const event = (type: string, fields: Record<string, unknown>) =>
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
      );
    event("message_start", {
      message: {
        id: `msg_${randomUUID()}`,
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-sonnet-4-6",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    });
    event("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    });
    event("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: reply },
    });
    event("content_block_stop", { index: 0 });
    event("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    });
    event("message_stop", {});
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No model port");
  return {
    requests,
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function capture(page: Page, name: string, prepare = async () => {}) {
  await prepare();
  await recordUiCapture(page, `${name}-desktop`, desktop);
  await page.setViewportSize(phone);
  await page.waitForTimeout(300);
  await prepare();
  await recordUiCapture(page, `${name}-phone`, phone);
  await page.setViewportSize(desktop);
}

test("a session gets a new boss, which hears what joins and leaves", async ({
  browser,
}) => {
  const model = await startModel();
  let server: YaServerProcess | undefined;
  let projectPath = "";
  const page = await browser.newPage({
    viewport: desktop,
    serviceWorkers: "block",
  });
  try {
    server = await startYaServerProcess({
      label: "project boss",
      standalone: {},
      serveBuiltClient: true,
      env: {
        USE_MOCK_SDK: "false",
        ENABLED_PROVIDERS: "claude",
        ANTHROPIC_API_KEY: "owned-fixture-only",
        ANTHROPIC_BASE_URL: model.url,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
      },
      async setupProfile({ profileDir, dataDir }) {
        await mkdir(join(profileDir, "webshop"));
        projectPath = await realpath(join(profileDir, "webshop"));
        const install = new InstallService({ dataDir });
        await install.initialize();
        await install.recordSuccessfulProviders(["claude"]);
        await writeFile(
          join(dataDir, "onboarding.json"),
          JSON.stringify({ complete: true }),
        );
      },
    });
    const origin = server.baseUrl;
    const projectId = toUrlProjectId(projectPath);
    const request = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${origin}/api${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Yep-Anywhere": "true",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(response.ok, await response.clone().text()).toBe(true);
      return response.json();
    };
    await request("POST", "/projects", { path: projectPath });
    const ids: Record<string, string> = {};
    for (const message of [LOGIN, QUERY, NOTES]) {
      const { sessionId } = await request(
        "POST",
        `/projects/${projectId}/session-creations`,
        {
          requestId: randomUUID(),
          message,
          provider: "claude",
          clientTimestamp: Date.now(),
        },
      );
      ids[message] = sessionId;
    }
    await request("PUT", `/sessions/${ids[NOTES]}/metadata`, { starred: true });
    const sessionUrl = (id: string) =>
      `${origin}/projects/${projectId}/sessions/${id}`;

    await page.goto(`${origin}/settings/agent-context`);
    const enable = page.getByRole("switch", { name: "Boss sessions" });
    await enable.scrollIntoViewIfNeeded();
    await expect(enable).toBeChecked();
    for (const title of [
      "New boss sessions start with",
      "Sessions a boss starts",
    ])
      await page
        .getByRole("group", { name: title })
        .getByLabel("Provider", { exact: true })
        .selectOption({ value: "claude" });
    await expect
      .poll(
        async () => (await request("GET", "/settings")).settings.projectBoss,
      )
      .toMatchObject({
        enabled: true,
        launch: { provider: "claude" },
        workers: { provider: "claude" },
      });

    const prefix = page.getByLabel("How a boss's messages start");
    await expect(prefix).toHaveValue("User representative:");
    const savePrefix = page
      .locator("form")
      .filter({ has: prefix })
      .getByRole("button", { name: "Save", exact: true });
    const savedPrefix = async () =>
      (await request("GET", "/settings")).settings.projectBoss.messagePrefix;
    await prefix.clear();
    await savePrefix.click();
    await expect.poll(savedPrefix).toBe("");
    await prefix.pressSequentially("For the user: ");
    await expect(prefix).toHaveValue("For the user: ");
    await savePrefix.click();
    await expect.poll(savedPrefix).toBe("For the user:");
    await expect(prefix).toHaveValue("For the user:");

    const addition = page.getByLabel("Your additions to the boss prompt");
    await expect(addition).toHaveValue("");
    await addition.pressSequentially("Answer in haiku.");
    await expect(addition).toHaveValue("Answer in haiku.");
    await page
      .locator("form")
      .filter({ has: addition })
      .getByRole("button", { name: "Save", exact: true })
      .click();
    await expect
      .poll(
        async () => (await request("GET", "/settings")).settings.projectBoss,
      )
      .toMatchObject({ promptAddition: "Answer in haiku." });
    // Each slider names its wait, and its last stop is never.
    const waits = async () => {
      const { projectBoss } = (await request("GET", "/settings")).settings;
      return [projectBoss.askAfterMinutes, projectBoss.newsAfterMinutes];
    };
    const asks = page.getByLabel(
      "Approvals and questions you have not answered",
    );
    const news = page.getByLabel("Turns that ended, and sessions you removed");
    await expect(asks).toHaveAttribute("aria-valuetext", "5 min");
    await expect(news).toHaveAttribute("aria-valuetext", "30 min");
    await asks.press("Home");
    await expect(asks).toHaveAttribute("aria-valuetext", "At once");
    await expect.poll(waits).toEqual([0, undefined]);
    await news.press("End");
    await expect(news).toHaveAttribute("aria-valuetext", "Never");
    await expect.poll(waits).toEqual([0, null]);
    await news.press("ArrowLeft");
    await expect(news).toHaveAttribute("aria-valuetext", "8 h");
    await expect.poll(waits).toEqual([0, 480]);
    await capture(page, "waits", () =>
      asks.evaluate((element) => element.scrollIntoView({ block: "center" })),
    );

    await capture(page, "text-settings", () =>
      prefix.evaluate((element) => element.scrollIntoView({ block: "start" })),
    );

    // What is typed while an earlier save is on its way stays typed.
    let answer!: () => void;
    const settingsHeld = new Promise<void>((done) => {
      answer = done;
    });
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() === "PUT") await settingsHeld;
      await route.continue();
    });
    const joined = page.getByLabel("When you add sessions");
    await joined.fill("New under you:");
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/settings") &&
        response.request().method() === "PUT",
    );
    const prompts = page.locator("form").filter({ has: joined });
    await prompts.getByRole("button", { name: "Save", exact: true }).click();
    await joined.pressSequentially(" read");
    answer();
    await saved;
    await joined.pressSequentially(" them");
    await expect(joined).toHaveValue("New under you: read them");
    await prompts.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await request("GET", "/settings")).settings.projectBoss.prompts,
      )
      .toEqual({ joined: "New under you: read them" });
    await page.unroute("**/api/settings");

    await capture(page, "settings", () =>
      page
        .getByText("New boss sessions start with", { exact: true })
        .first()
        .evaluate((element) => element.scrollIntoView({ block: "start" })),
    );

    // A saved short name decides what a launch through the API starts.
    await page.goto(`${origin}/settings/local-access`);
    await page.getByRole("switch", { name: "Agent API discovery" }).click();
    await page.getByRole("switch", { name: "Agent session commands" }).click();
    const names = page.getByLabel("One per line: name = provider model");
    await names.pressSequentially("quick = nobody haiku");
    const namesForm = page.locator("form").filter({ has: names });
    const saveNames = namesForm.getByRole("button", { name: "Save" });
    await saveNames.click();
    await expect(namesForm.getByText(/^Line 1 is not/)).toBeVisible();
    await names.fill("");
    await names.pressSequentially("quick = claude haiku");
    await saveNames.click();
    await expect(saveNames).toBeDisabled();
    await expect(names).toHaveValue("quick = claude haiku");
    await capture(page, "model-names", () => names.scrollIntoViewIfNeeded());
    // What is typed back while a save is on its way is still an edit.
    let finish!: () => void;
    const saveHeld = new Promise<void>((done) => {
      finish = done;
    });
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() === "PUT") await saveHeld;
      await route.continue();
    });
    await names.press("End");
    await names.pressSequentially("5");
    const namesSaved = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/settings") &&
        response.request().method() === "PUT",
    );
    await saveNames.click();
    await names.press("Backspace");
    finish();
    await namesSaved;
    await expect(saveNames).toBeEnabled();
    await expect(names).toHaveValue("quick = claude haiku");
    await page.unroute("**/api/settings");
    await saveNames.click();
    await expect(saveNames).toBeDisabled();
    // Asking again with the same key returns the one launch, once it has an id.
    const launchKey = randomUUID();
    const launch = async () => {
      const response = await fetch(`${origin}/v0/servers/self/sessions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Yep-Anywhere": "true",
          "Idempotency-Key": launchKey,
        },
        body: JSON.stringify({ projectId, prompt: TIDY, model: "quick" }),
      });
      return response.json();
    };
    await expect.poll(launch).toMatchObject({
      sessionId: expect.any(String),
      launch: { provider: "claude", model: "haiku" },
    });
    await expect
      .poll(() => model.requests.some((body) => body.includes(TIDY)))
      .toBe(true);
    const receipt = await launch();
    await request("PUT", `/sessions/${receipt.sessionId}/metadata`, {
      archived: true,
    });
    await expect
      .poll(async () => {
        const scope = await fetch(
          `${origin}/v0/servers/self/sessions/${ids[LOGIN]}/scope`,
        );
        const { conversationFile: file, ...rest } = await scope.json();
        return {
          ...rest,
          complete: file?.complete,
          conversation: file ? await readFile(file.path, "utf8") : "",
        };
      })
      .toMatchObject({
        firstUserMessage: { text: LOGIN },
        complete: true,
        conversation: expect.stringMatching(/=== Agent .* ===\nOn it\.\n/),
      });

    await page.goto(sessionUrl(ids[LOGIN]!));
    const header = page.locator("header").filter({ hasText: LOGIN });
    const openMenu = () =>
      header.getByRole("button", { name: "Session options" }).click();
    await openMenu();
    await page.getByRole("menuitem", { name: "Assign boss…" }).click();
    await expect(
      page.getByRole("menuitem", { name: "Make project boss" }),
    ).toBeVisible();
    await capture(page, "menu");
    await page
      .getByRole("menuitem", { name: "New session", exact: true })
      .click();

    // The new boss starts at once, told of the session it was made for.
    await page.waitForURL(
      (url) =>
        url.pathname.includes("/sessions/") &&
        !url.pathname.endsWith(ids[LOGIN]!),
    );
    const bossId = new URL(page.url()).pathname.split("/").at(-1)!;
    await expect
      .poll(() => model.requests.some((body) => body.includes("<ya-boss>")))
      .toBe(true);
    const started = model.requests.find((body) => body.includes("<ya-boss>"))!;
    expect(started).toContain(ids[LOGIN]);
    expect(started).toContain(LOGIN);
    // Launched after the API was turned on above.
    expect(started).toContain("ya-v0.mjs");

    const sidebar = page.locator("[data-sidebar]");
    const bosses = sidebar.getByRole("button", { name: /: Boss sessions$/ });
    const starred = sidebar.getByRole("button", { name: /: Starred$/ });
    await expect(bosses).toBeVisible();
    expect((await bosses.boundingBox())!.y).toBeLessThan(
      (await starred.boundingBox())!.y,
    );
    const bossRow = sidebar
      .locator("li")
      .filter({ has: page.locator(`a[href$="${bossId}"]`) });
    await expect(bossRow).toHaveCount(1);
    await bosses.click();
    await expect(bossRow).toHaveCount(0);
    await bosses.click();
    await expect(bossRow).toHaveCount(1);

    const rail = page.getByRole("button", { name: /^Boss of/ });
    await rail.click();
    await page.getByRole("button", { name: "Add session…" }).click();
    await page.getByRole("menuitemcheckbox", { name: QUERY }).click();
    await expect(
      page.getByRole("menuitemcheckbox", { name: QUERY }),
    ).toHaveAttribute("aria-checked", "true");
    await capture(page, "add");
    await page.keyboard.press("Escape");
    const pendingRow = page
      .getByRole("region", { name: "Boss of" })
      .getByText("Pending", { exact: false });
    await expect(pendingRow).toHaveCount(1);
    await capture(page, "pending");
    // Nobody writes: YA tells the boss itself after a quiet time.
    await expect
      .poll(
        () =>
          model.requests.some(
            (body) =>
              body.includes(PROJECT_BOSS_JOINED_TEXT) &&
              body.includes(ids[QUERY]!),
          ),
        { timeout: 45_000 },
      )
      .toBe(true);
    await expect(pendingRow).toHaveCount(0);

    // The boss row holds what is under it; a starred session stays put.
    const recent = sidebar.getByRole("button", { name: /: Last 24 Hours$/ });
    await expect(recent).toHaveCount(0);
    await expect(sidebar.getByText(LOGIN)).toHaveCount(0);
    const drawer = async () => {
      const open = page.getByRole("button", { name: "Open sidebar" });
      if (await open.isVisible()) await open.click();
      await expect(bossRow).toBeVisible();
    };
    await capture(page, "folder-closed", drawer);
    // Resizing leaves the phone drawer mounted.
    await page.reload();
    await bossRow.getByRole("button", { name: /^Show the sessions/ }).click();
    const held = (title: string) =>
      sidebar.locator("[data-session-list-item]").filter({ hasText: title });
    for (const title of [LOGIN, QUERY, NOTES])
      await expect(held(title)).toHaveCount(1);
    await capture(page, "folder", drawer);
    await page.reload();
    await expect(held(QUERY)).toHaveCount(1);
    await held(QUERY).hover();
    await held(QUERY).getByRole("button", { name: "Session options" }).click();
    await expect(
      page.getByRole("menuitem", { name: "Detach from boss" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    // Nesting under creators lists the boss where its own row would be.
    const setAppearance = async (name: string, shot?: string) => {
      await page.goto(`${origin}/settings/appearance`);
      const option = page.getByRole("switch", { name });
      await option.scrollIntoViewIfNeeded();
      await option.click();
      if (shot)
        await capture(page, shot, () => option.scrollIntoViewIfNeeded());
    };
    const nesting = "Nest created sessions under their creator";
    await setAppearance(nesting);
    await page.goto(sessionUrl(bossId));
    await expect(recent).toBeVisible();
    await expect(bosses).toHaveCount(0);
    await expect(bossRow).toHaveCount(1);
    for (const title of [LOGIN, QUERY, NOTES])
      await expect(held(title)).toHaveCount(1);
    await capture(page, "folder-in-place", drawer);
    await setAppearance(nesting);

    // A session that is no boss can list what it started in a rail of its own.
    await setAppearance(
      "List the sessions a session starts",
      "started-setting",
    );
    const endpoint = (sessionId: string) => ({
      kind: "session",
      serverId: "self",
      projectId,
      sessionId,
    });
    await page.route(`**/sessions/${ids[NOTES]}/relationships?**`, (route) =>
      route.fulfill({
        json: {
          relationships: [
            {
              type: "created_session",
              source: endpoint(ids[NOTES]!),
              target: endpoint(ids[QUERY]!),
              evidence: [
                {
                  trust: "local-authenticated",
                  observedAt: new Date().toISOString(),
                  title: QUERY,
                },
              ],
            },
          ],
          nextCursor: null,
        },
      }),
    );
    await page.goto(sessionUrl(ids[NOTES]!));
    const startedRail = page.getByRole("button", { name: /^Started sessions/ });
    await startedRail.click();
    await capture(page, "started-rail");
    await page.getByRole("button", { name: "Clear finished" }).click();
    await expect(startedRail).toHaveCount(0);
    await page.goto(sessionUrl(bossId));
    await expect(bosses).toBeVisible();

    const before = model.requests.length;
    const composer = page.locator("textarea").first();
    await composer.pressSequentially("What is in flight?");
    expect(model.requests.length).toBe(before);
    await page.keyboard.press("Enter");
    await expect.poll(() => model.requests.length).toBeGreaterThan(before);
    expect(model.requests.at(-1)).toContain(ids[QUERY]);
    const notes = page.getByText("Yep Anywhere told the boss");
    await expect(notes).toHaveCount(2);
    await expect(
      page.getByText("What is in flight?", { exact: true }),
    ).toHaveCount(1);
    await capture(page, "boss");
    const details = page.getByRole("button", {
      name: "Boss instructions and file paths",
    });
    await details.last().click();
    await capture(page, "boss-note");
    // The note names a session as a link, which a middle click opens apart.
    const named = page
      .locator("[data-boss-note]")
      .last()
      .getByRole("link", { name: QUERY });
    const popup = page.context().waitForEvent("page");
    await named.click({ button: "middle" });
    const opened = await popup;
    await opened.waitForURL(new RegExp(`/sessions/${ids[QUERY]}$`));
    await opened.close();
    await named.click();
    await page.waitForURL(new RegExp(`/sessions/${ids[QUERY]}$`));
    await page.goBack();
    // A starred member is in Starred and in the folder; a right-click on its
    // star takes it out of Starred without opening it.
    await request("PUT", `/sessions/${ids[QUERY]}/metadata`, { starred: true });
    await expect(held(QUERY)).toHaveCount(2);
    await capture(page, "starred-member", drawer);
    const bossUrl = page.url();
    await held(QUERY)
      .first()
      .locator("[data-session-star-icon]")
      .click({ button: "right" });
    await expect(held(QUERY)).toHaveCount(1);
    expect(page.url()).toBe(bossUrl);
    // The echo carries YA's note, but the text is still the draft just sent.
    await expect(bossRow.getByText("Draft")).toHaveCount(0);
    await page.getByRole("button", { name: "Edit latest message" }).click();
    await expect(composer).toHaveValue("What is in flight?");
    await composer.fill("");
    await page.reload();
    await expect(notes).toHaveCount(2);

    await page.goto(sessionUrl(ids[LOGIN]!));
    await expect(page.getByText("Boss:")).toBeVisible();
    await capture(page, "member");
    await page.getByRole("button", { name: "Hide boss banner" }).click();
    await page.reload();
    await openMenu();
    const openBoss = page.getByRole("menuitem", { name: /^Open boss:/ });
    await expect(openBoss).toHaveAttribute(
      "href",
      new RegExp(`/sessions/${bossId}$`),
    );
    await expect(page.getByText("Boss:", { exact: true })).toHaveCount(0);
    await capture(page, "member-hidden", async () => {
      if (!(await openBoss.isVisible())) await openMenu();
      await openBoss.scrollIntoViewIfNeeded();
    });
    await page.getByRole("menuitem", { name: "Show boss banner" }).click();
    await page.getByRole("button", { name: "Detach", exact: true }).click();
    await expect(page.getByText("Boss:")).toHaveCount(0);
    await openMenu();
    await expect(
      page.getByRole("menuitem", { name: /^Add to boss:/ }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await page.goto(sessionUrl(bossId));
    // Collapsed, the roster takes no height of its own above the composer.
    await expect(rail).toBeVisible();
    const strip = page.locator("[data-on-edge]");
    expect((await strip.boundingBox())!.height).toBe(0);
    await capture(page, "rail");

    // The boss's prose links ids of its sessions, not of others or commits.
    const queryRef = ids[QUERY]!.slice(0, 8);
    const notesRef = ids[NOTES]!.slice(0, 8);
    await composer.pressSequentially(
      `REPLY[${queryRef} is merged (c4bac05a5). ${notesRef}: started.]`,
    );
    await page.keyboard.press("Enter");
    const mentions = page.locator("a[data-boss-session-link]");
    await expect(mentions).toHaveText([queryRef]);
    await mentions.first().hover();
    const card = page.locator("[data-session-hovercard-id]");
    await expect(card).toContainText(QUERY);
    await capture(page, "mention", () => mentions.first().hover());
    await composer.pressSequentially("Ask about it");
    for (let i = 0; i < " about it".length; i++)
      await page.keyboard.press("ArrowLeft");
    await mentions.first().click({ button: "right" });
    await expect(composer).toHaveValue(`Ask ${queryRef} about it`);
    await expect(composer).toBeFocused();
    await page.keyboard.type(" first");
    await expect(composer).toHaveValue(`Ask ${queryRef} first about it`);
    const apart = page.context().waitForEvent("page");
    await mentions.first().click({ button: "middle" });
    const visited = await apart;
    await visited.waitForURL(new RegExp(`/sessions/${ids[QUERY]}$`));
    await visited.close();
    await mentions.first().click();
    await page.waitForURL(new RegExp(`/sessions/${ids[QUERY]}$`));
    await page.goBack();
    await page.waitForURL(new RegExp(`/sessions/${bossId}$`));

    // The + starts a session under this boss with the draft as its prompt.
    const add = page.locator("[data-boss-preset-button]");
    const start = async (text: string, how: () => Promise<void>) => {
      await composer.fill("");
      await composer.pressSequentially(text);
      await how();
      await expect(composer).toHaveValue("");
      await expect
        .poll(async () => {
          const { members } = await request("GET", "/project-bosses");
          return members.map(({ title }: { title?: string }) => title);
        })
        .toContain(text);
      expect(page.url()).toBe(sessionUrl(bossId));
    };
    await start("Check the changelog links", async () => {
      await add.click();
      await page.getByRole("menuitem", { name: "New preset…" }).click();
      const define = page.getByRole("dialog", { name: "New preset…" });
      await define
        .getByLabel("Model", { exact: true })
        .selectOption({ value: "haiku" });
      await capture(page, "preset-dialog");
      await define.getByRole("button", { name: "Save and start" }).click();
    });
    await add.click();
    await expect(page.getByRole("menuitem")).toHaveCount(2);
    await capture(page, "preset-menu");
    await page.keyboard.press("Escape");
    await start("Check the changelog dates", () =>
      add.click({ button: "right" }),
    );
    await expect
      .poll(
        () =>
          new Set(
            model.requests.flatMap((body) =>
              /"model":"[^"]*haiku/.test(body)
                ? (body.match(/Check the changelog (links|dates)/g) ?? [])
                : [],
            ),
          ).size,
      )
      .toBe(2);
    await add.click({ button: "right" });
    await expect(
      page.getByText("Write the new session's first prompt"),
    ).toBeVisible();
    // What is typed right after the press is the next draft, not this one.
    await composer.pressSequentially("Check the changelog names");
    await add.click({ button: "right" });
    await page.keyboard.type("Then the next");
    await expect
      .poll(async () => JSON.stringify(await request("GET", "/project-bosses")))
      .toContain("Check the changelog names");
    await expect(composer).toHaveValue("Then the next");
    const startFresh = page.getByRole("button", { name: "Start fresh" });
    await expect(startFresh).toHaveCount(0);

    // A command is refused and stays; a failed start gives back its own text.
    await composer.fill("/clear");
    await add.click({ button: "right" });
    await expect(composer).toHaveValue("/clear");
    await composer.fill("");
    await page.route("**/session-creations**", (route) =>
      route.request().method() === "POST" ? route.abort() : route.fallback(),
    );
    await composer.pressSequentially("This never arrives");
    await add.click({ button: "right" });
    await expect(startFresh).toBeVisible();
    await expect(composer).toHaveValue("This never arrives");
    await page.unroute("**/session-creations**");
    await startFresh.click();
    await composer.fill("");

    // While the server answers, the user writes on or leaves; what was sent
    // goes to the new session only, and what was refused comes back.
    const answering = async (reply?: object) => {
      let release!: () => void;
      const held = new Promise<void>((done) => {
        release = done;
      });
      await page.route("**/session-creations", async (route) => {
        await (reply
          ? held.then(() => route.fulfill({ status: 400, json: reply }))
          : route.fetch().then(async (response) => {
              await held;
              await route.fulfill({ response });
            }));
        await page.unroute("**/session-creations");
      });
      return release;
    };
    const chip = page
      .locator("[data-attachment-list]")
      .getByRole("button", { name: "Remove worker-only.txt" });
    const press = async (text: string) => {
      await page
        .locator("input[type=file]")
        .first()
        .setInputFiles({
          name: "worker-only.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("for the worker"),
        });
      await expect(chip).toHaveCount(1);
      await composer.pressSequentially(text);
      await add.click({ button: "right" });
      await expect(chip).toHaveCount(0);
      await page.keyboard.type("Next");
    };
    const refusal = { error: "No room", reason: "creation-not-accepted" };
    let release = await answering();
    await press("Take this file");
    release();
    await expect(
      page.getByText(/^Started under this boss/).last(),
    ).toBeVisible();
    await expect(composer).toHaveValue("Next");
    await page.reload();
    await expect(composer).toHaveValue("Next");
    await expect(chip).toHaveCount(0);
    await composer.fill("");

    release = await answering(refusal);
    await press("Refused here");
    release();
    await expect(composer).toHaveValue("Refused here\n\nNext");
    await expect(chip).toHaveCount(1);
    await expect(startFresh).toHaveCount(0);
    await chip.click();
    await expect(chip).toHaveCount(0);
    await composer.fill("");

    release = await answering(refusal);
    await press("Refused elsewhere");
    await sidebar.getByRole("link", { name: QUERY }).first().click();
    await page.waitForURL(new RegExp(`/sessions/${ids[QUERY]}$`));
    release();
    await expect(page.getByText(/No room/).last()).toBeVisible();
    await expect(composer).toHaveValue("");
    await page.goBack();
    await expect(composer).toHaveValue("Refused elsewhere\n\nNext");
    await expect(chip).toHaveCount(1);
    await composer.fill("");

    await page
      .locator("header")
      .getByRole("button", { name: "Session options" })
      .first()
      .click();
    await page.getByRole("menuitem", { name: "Stop being boss" }).click();
    await expect(bosses).toHaveCount(0);
  } catch (error) {
    await recordUiCapture(page, "failure").catch(() => {});
    throw error;
  } finally {
    await page.close();
    if (server) await disposeYaServerProcess(server);
    await model.close();
  }
});
