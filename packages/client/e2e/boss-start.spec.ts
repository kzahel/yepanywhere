import { randomUUID } from "node:crypto";
import { expect, type Page, type Request, test } from "@playwright/test";
import { resolveClaudeSdkNativeExecutable } from "../../server/src/sdk/providers/claude-executable.js";
import {
  startBossModel,
  startBossServer,
} from "./support/project-boss-fixture.js";
import { recordUiCapture } from "./support/ui-capture.js";
import {
  disposeYaServerProcess,
  type YaServerProcess,
} from "./support/ya-server-process.js";

// Owns server and native CLI startup and nine short provider turns.
test.setTimeout(150_000);
test.skip(
  !resolveClaudeSdkNativeExecutable(),
  "Requires the pinned native Claude CLI",
);

/** Dictation whose last words arrive when the test calls `finishSpeech`. */
const installSlowDictation = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem("yep-anywhere-voice-input-enabled", "true");
    localStorage.setItem("yep-anywhere-speech-method", "browser-native");
    class SlowRecognition extends EventTarget {
      onstart?: (event: Event) => void;
      onend?: (event: Event) => void;
      onresult?: (event: Event) => void;
      start() {
        queueMicrotask(() => this.onstart?.(new Event("start")));
      }
      stop() {
        const words = { transcript: "late words", confidence: 1 };
        const result = { isFinal: true, length: 1, 0: words };
        Object.assign(window, {
          finishSpeech: () => {
            this.onresult?.(
              Object.assign(new Event("result"), {
                resultIndex: 0,
                results: { length: 1, 0: result, item: () => result },
              }),
            );
            this.onend?.(new Event("end"));
          },
        });
      }
      abort() {}
    }
    Object.assign(window, {
      SpeechRecognition: SlowRecognition,
      webkitSpeechRecognition: SlowRecognition,
    });
  });

test("a start under the boss keeps its prompt and files apart from the next draft", async ({
  browser,
}) => {
  const model = await startBossModel();
  let server: YaServerProcess | undefined;
  const page = await browser.newPage({
    viewport: { width: 1200, height: 600 },
    serviceWorkers: "block",
  });
  try {
    const started = await startBossServer(model);
    server = started.server;
    const { origin, projectId, projectPath, request } = started;
    await request("POST", "/projects", { path: projectPath });
    const create = async (message: string): Promise<string> =>
      (
        await request("POST", `/projects/${projectId}/session-creations`, {
          requestId: randomUUID(),
          message,
          provider: "claude",
          clientTimestamp: Date.now(),
        })
      ).sessionId;
    const boss = await create("Run the shop");
    const other = await create("Write the release notes");
    await expect
      .poll(() => model.requests.some((body) => body.includes("Run the shop")))
      .toBe(true);
    await request("PUT", `/sessions/${boss}/project-boss`, { role: "boss" });
    await request("PUT", "/settings", {
      projectBoss: { presets: [{ provider: "claude", model: "haiku" }] },
    });

    await installSlowDictation(page);
    let uploadHeld = Promise.resolve();
    let uploadReached = () => {};
    await page.routeWebSocket("**/staging/drafts/upload/ws", (socket) => {
      const backend = socket.connectToServer();
      backend.onMessage(async (message) => {
        uploadReached();
        await uploadHeld;
        socket.send(message);
      });
    });
    await page.goto(`${origin}/projects/${projectId}/sessions/${boss}`);
    const composer = page.locator("textarea[data-composer-input]");
    const add = page.locator("[data-boss-preset-button]");
    const chip = (name: string) =>
      page
        .locator("[data-attachment-list]")
        .getByRole("button", { name: `Remove ${name}` });
    const pick = (name: string) =>
      page
        .locator("input[type=file]")
        .first()
        .setInputFiles({
          name,
          mimeType: "text/plain",
          buffer: Buffer.from(name),
        });
    const attach = async (name: string) => {
      await pick(name);
      await expect(chip(name)).toBeVisible();
    };
    const press = async (text: string) => {
      await composer.pressSequentially(text);
      await add.click({ button: "right" });
      await expect(composer).toHaveValue("");
    };
    /** Holds the next start's answer; `reached` once the request is made. */
    const holdAnswer = async (kind: "accept" | "refuse") => {
      let release!: () => void;
      const held = new Promise<void>((done) => {
        release = done;
      });
      let arrive!: () => void;
      const reached = new Promise<void>((done) => {
        arrive = done;
      });
      await page.route(
        "**/session-creations",
        async (route) => {
          const answer =
            kind === "accept"
              ? { response: await route.fetch() }
              : {
                  status: 400,
                  json: { error: "No room", reason: "creation-not-accepted" },
                };
          arrive();
          await held;
          // The page may have been reloaded meanwhile.
          await route.fulfill(answer).catch(() => {});
        },
        { times: 1 },
      );
      return { release, reached };
    };
    const settled = () =>
      expect
        .poll(() =>
          page.evaluate(
            () =>
              Object.keys(localStorage).filter((key) => key.includes(":boss:"))
                .length,
          ),
        )
        .toBe(0);
    const workers = async (title: string) =>
      (await request("GET", "/project-bosses")).members.filter(
        (member: { title?: string }) => member.title?.startsWith(title),
      ).length;
    const empty = async () => {
      await composer.fill("");
      while (await chip("").count()) await chip("").first().click();
    };

    // The menu once; its choice is what a right-click repeats.
    await composer.pressSequentially("Sort the shelves");
    await add.click();
    await page.getByRole("menuitem", { name: /haiku/i }).click();
    await settled();

    // Accepted: neither what is attached nor a reload brings it back.
    await attach("worker.txt");
    let answer = await holdAnswer("accept");
    await press("Count the stock");
    await answer.reached;
    await expect(chip("worker.txt")).toHaveCount(0);
    await attach("next.txt");
    answer.release();
    await settled();
    await page.reload();
    await expect(chip("next.txt")).toBeVisible();
    await expect(chip("worker.txt")).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await empty();

    // Refused: both come back ahead of the next draft and its files.
    await attach("worker.txt");
    answer = await holdAnswer("refuse");
    await press("Refused here");
    await attach("next.txt");
    await page.keyboard.type("Next");
    answer.release();
    await expect(composer).toHaveValue("Refused here\n\nNext");
    await expect(chip("worker.txt")).toBeVisible();
    await expect(chip("next.txt")).toBeVisible();
    await settled();
    await empty();

    // Also to a boss's page that is not the one showing.
    await attach("worker.txt");
    answer = await holdAnswer("refuse");
    await press("Refused elsewhere");
    await page.keyboard.type("Next");
    await page
      .getByRole("link", { name: "Write the release notes" })
      .first()
      .click();
    await page.waitForURL(new RegExp(`/sessions/${other}$`));
    answer.release();
    await expect(page.getByText(/No room/).last()).toBeVisible();
    await expect(composer).toHaveValue("");
    await page.goBack();
    await expect(composer).toHaveValue("Refused elsewhere\n\nNext");
    await expect(chip("worker.txt")).toBeVisible();
    await empty();

    // A reload before the answer finds out what became of it.
    answer = await holdAnswer("accept");
    await press("Accepted unseen");
    await answer.reached;
    await page.reload();
    answer.release();
    await expect(
      page.getByText(/^Started under this boss/).last(),
    ).toBeVisible();
    await settled();
    await expect(composer).toHaveValue("");
    expect(await workers("Accepted unseen")).toBe(1);

    await attach("worker.txt");
    answer = await holdAnswer("refuse");
    await press("Refused unseen");
    await answer.reached;
    await page.keyboard.type("Next");
    const again = await holdAnswer("refuse");
    again.release();
    await page.reload();
    answer.release();
    await expect(composer).toHaveValue("Refused unseen\n\nNext");
    await expect(chip("worker.txt")).toBeVisible();
    await settled();
    await empty();

    // Two at once are two sessions.
    answer = await holdAnswer("accept");
    await press("First of two");
    await answer.reached;
    await press("Second of two");
    await expect.poll(() => workers("Second of two")).toBe(1);
    answer.release();
    await settled();
    expect(await workers("First of two")).toBe(1);
    await expect(composer).toHaveValue("");

    // A file still uploading goes with the prompt it was picked for.
    const starts: Request[] = [];
    page.on("request", (sent) => {
      if (sent.method() === "POST" && sent.url().endsWith("/session-creations"))
        starts.push(sent);
    });
    const files = () =>
      starts
        .at(-1)
        ?.postDataJSON()
        .stagedAttachments?.map(
          (file: { originalName: string }) => file.originalName,
        );
    let finishUpload!: () => void;
    uploadHeld = new Promise<void>((done) => {
      finishUpload = done;
    });
    const uploading = new Promise<void>((done) => {
      uploadReached = done;
    });
    await pick("slow.txt");
    await uploading;
    await press("Wait for the file");
    await composer.pressSequentially("Meanwhile, boss");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    finishUpload();
    await expect.poll(files).toEqual(["slow.txt"]);
    await expect
      .poll(() =>
        model.requests.find((body) => body.includes("Meanwhile, boss")),
      )
      .toBeTruthy();
    expect(
      model.requests.find((body) => body.includes("Meanwhile, boss")),
    ).not.toContain("slow.txt");
    await settled();
    await expect(chip("slow.txt")).toHaveCount(0);

    // Dictated words that arrive late take no file of the next draft.
    starts.length = 0;
    await composer.pressSequentially("Dictated");
    await page.getByRole("button", { name: "Start voice input" }).click();
    await expect(
      page.getByRole("button", { name: "Stop voice input" }),
    ).toBeVisible();
    await add.click({ button: "right" });
    await expect(composer).toHaveValue("");
    // Meanwhile another prompt can start its own session.
    await press("Not dictated");
    await expect.poll(() => starts.length).toBe(1);
    expect(starts[0]?.postDataJSON().message).toBe("Not dictated");
    await expect.poll(() => workers("Not dictated")).toBe(1);
    await composer.pressSequentially("Next");
    await attach("next.txt");
    answer = await holdAnswer("refuse");
    await page.evaluate(() =>
      (window as unknown as { finishSpeech(): void }).finishSpeech(),
    );
    await answer.reached;
    expect(starts[1]?.postDataJSON().message).toContain("late words");
    expect(files()).toBeUndefined();
    await expect(composer).toHaveValue("Next");
    await expect(chip("next.txt")).toBeVisible();
    answer.release();
    await expect(composer).toHaveValue(/^Dictated late words\n\nNext$/);
    await settled();
  } catch (error) {
    await recordUiCapture(page, "failure").catch(() => {});
    throw error;
  } finally {
    await page.close();
    if (server) await disposeYaServerProcess(server);
    await model.close();
  }
});
