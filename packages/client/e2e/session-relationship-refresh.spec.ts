import { join } from "node:path";
import { e2ePaths, expect, test } from "./fixtures.js";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
  typingAckTargetMs,
} from "./support/typing-diagnostics.js";
import { recordUiCapture } from "./support/ui-capture.js";

const projectId = Buffer.from(join(e2ePaths.tempDir, "mockproject")).toString(
  "base64url",
);
const sessionId = "mock-session-001";
const workerId = "v0-test-worker";
test.use({ serviceWorkers: "block" });

for (const viewport of [
  { name: "desktop", width: 1000, height: 600 },
  { name: "phone", width: 375, height: 812 },
]) {
  test(`late relationship publication preserves typing and transcript on ${viewport.name}`, async ({
    page,
    baseURL,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    if (viewport.name === "phone") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    }
    const timestamp = "2026-11-04T00:00:00.000Z";
    const messages = Array.from({ length: 160 }, (_, index) => ({
      uuid: `relationship-message-${index}`,
      type: index % 2 ? "assistant" : "user",
      timestamp,
      message: {
        role: index % 2 ? "assistant" : "user",
        content: `Relationship test turn ${index}. ${"Persist the original transcript. ".repeat(8)}`,
      },
    }));
    const parent = {
      id: sessionId,
      projectId,
      projectName: "mockproject",
      provider: "codex",
      title: "Durable relationships",
      customTitle: "Durable relationships",
      createdAt: timestamp,
      updatedAt: timestamp,
      messageCount: messages.length,
      ownership: { owner: "none" },
    };
    const worker = {
      id: workerId,
      projectId,
      projectName: "mockproject",
      provider: "codex",
      model: "gpt-5.4",
      title: "Inspect the release notes and check the retry behavior",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
      messageCount: 0,
      ownership: { owner: "self", processId: "worker-process" },
      createdBySessionId: sessionId,
      activity: "waiting-input",
      pendingInputType: "user-question",
    };
    await page.route(/\/api\/sessions(?:\?|$)/, (route) =>
      route.fulfill({
        json: {
          sessions: [
            worker,
            parent,
            ...Array.from({ length: 200 }, (_, i) => ({
              id: `other-session-${i}`,
              projectId,
              projectName: "mockproject",
              provider: "codex",
              title: `Unrelated session ${i}`,
              createdAt: timestamp,
              updatedAt: timestamp,
              messageCount: 1,
              ownership: { owner: "none" },
            })),
          ],
          hasMore: false,
          projects: [{ id: projectId, name: "mockproject" }],
          stats: {
            totalCount: 202,
            unreadCount: 0,
            starredCount: 0,
            archivedCount: 0,
            providerCounts: { codex: 202 },
            executorCounts: { local: 202 },
          },
        },
      }),
    );
    // The inbox carries session titles too; the server's own would replace the
    // fixture's whenever that response arrives last.
    await page.route(/\/api\/inbox(?:\?|$)/, (route) =>
      route.fulfill({
        json: {
          needsAttention: [],
          active: [],
          recentActivity: [],
          unread8h: [],
          unread24h: [],
        },
      }),
    );
    await page.route("**/api/processes?includeTerminated=true", (route) =>
      route.fulfill({
        json: {
          processes: [
            {
              id: "worker-process",
              sessionId: workerId,
              sessionTitle: worker.title,
              projectId,
              projectName: "mockproject",
              state: "waiting-input",
              startedAt: worker.createdAt,
              queueDepth: 0,
              model: worker.model,
              provider: worker.provider,
            },
          ],
          terminatedProcesses: [],
        },
      }),
    );
    await page.route(
      new RegExp(
        `/api/projects/[^/]+/sessions/${workerId}(?:/metadata)?(?:\\?|$)`,
      ),
      (route) =>
        route.fulfill({
          json: {
            session: { ...worker, ownership: { owner: "none" } },
            messages: [],
            ownership: { owner: "none" },
            pendingInputRequest: null,
          },
        }),
    );
    let published = false,
      transcriptReads = 0,
      metadataReads = 0;
    const children = [
      {
        id: "late-child",
        parentSessionId: sessionId,
        title: "Durable reviewer",
        agentType: "Explore",
        updatedAt: timestamp,
      },
    ];
    await page.route(
      new RegExp(
        `/api/projects/[^/]+/sessions/${sessionId}(?:/metadata)?(?:\\?|$)`,
      ),
      (route) => {
        const metadata = new URL(route.request().url()).pathname.endsWith(
          "/metadata",
        );
        if (metadata) metadataReads++;
        else transcriptReads++;
        return route.fulfill({
          json: {
            session: {
              ...parent,
              ...(published ? { providerChildren: children } : {}),
            },
            ...(metadata
              ? {}
              : {
                  messages,
                  ownership: { owner: "none" },
                  pendingInputRequest: null,
                  pagination: {
                    hasOlderMessages: false,
                    totalMessageCount: messages.length,
                    returnedMessageCount: messages.length,
                    totalCompactions: 0,
                  },
                }),
          },
        });
      },
    );
    const listeners: Array<() => void> = [];
    await page.routeWebSocket("**/api/ws", (socket) => {
      const upstream = socket.connectToServer();
      socket.onMessage((wire) => {
        const message = JSON.parse(
          typeof wire === "string" ? wire : wire.subarray(1).toString("utf8"),
        );
        if (message.type === "subscribe" && message.channel === "activity") {
          let eventId = 0;
          listeners.push(() => {
            for (const data of [
              { type: "session-metadata-changed", sessionId, timestamp },
              {
                type: "session-updated",
                projectId,
                sessionId: `other-session-${eventId % 200}`,
                messageCount: eventId,
                timestamp: new Date().toISOString(),
              },
            ]) {
              socket.send(
                JSON.stringify({
                  type: "event",
                  subscriptionId: message.subscriptionId,
                  eventId: `relationship-${eventId++}`,
                  eventType: data.type,
                  data,
                }),
              );
            }
          });
        }
        upstream.send(wire);
      });
    });
    await page.goto(`${baseURL}/projects/${projectId}/sessions/${sessionId}`);
    const composer = page.locator("[data-composer-input]");
    await expect(composer).toBeVisible();
    const field = await composer.elementHandle();
    await expect(
      page.getByRole("button", {
        name: /Subagent Codex · Inspect the release notes/,
      }),
    ).toBeVisible();
    await expect.poll(() => listeners.length).toBeGreaterThan(0);
    const main = page.getByRole("main");
    const transcript = main.getByText(/Relationship test turn 159\./);
    await expect(transcript).toBeVisible();
    await expect(main.locator("[data-message-list]")).not.toHaveAttribute(
      "aria-busy",
      "true",
    );
    const node = await transcript.elementHandle();
    await composer.focus();
    await expect(composer).toBeFocused();
    const recordTyping = await startTypingDiagnostics(composer, {
      limitMs: typingAckTargetMs,
    });
    await composer.evaluate((element) => {
      const field = element as HTMLTextAreaElement & {
        acks: { value: string; latency: number }[];
      };
      field.acks = [];
      field.addEventListener("keydown", (event) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            field.acks.push({
              value: field.value,
              latency: performance.now() - event.timeStamp,
            }),
          ),
        ),
      );
    });
    // Controller wall time includes Playwright IPC and assertion round trips;
    // the input contract is browser keydown → painted retained field value.
    const delays: number[] = [];
    const prefixes: string[] = [];
    let draft = "";
    let readsBeforePublication = 0;
    for (const character of "Keep this draft while child metadata arrives") {
      if (draft.length >= 5) {
        if (!published) readsBeforePublication = transcriptReads;
        published = true;
        for (const emit of listeners) emit();
      }
      draft += character;
      const start = performance.now();
      await page.keyboard.type(character);
      await expect(composer).toHaveValue(draft);
      delays.push(performance.now() - start);
      prefixes.push(draft);
      await expect
        .poll(() =>
          composer.evaluate(
            (element) =>
              (
                element as HTMLTextAreaElement & { acks: { value: string }[] }
              ).acks.at(-1)?.value,
          ),
        )
        .toBe(draft);
    }
    await expect.poll(() => metadataReads).toBeGreaterThan(0);
    const summary = page.getByRole("button", {
      name: /Subagents 1 active · 1 finished 1 approval/,
    });
    await expect(summary).toBeVisible();
    await expect(composer).toBeFocused();
    expect(
      await field!.evaluate((element) => element === document.activeElement),
    ).toBe(true);
    expect(transcriptReads).toBe(readsBeforePublication);
    expect(await node!.evaluate((element) => element.isConnected)).toBe(true);
    const acks = await composer.evaluate(
      (element) =>
        (
          element as HTMLTextAreaElement & {
            acks: { value: string; latency: number }[];
          }
        ).acks,
    );
    expect(acks.map((ack) => ack.value)).toEqual(prefixes);
    const slowest = Math.max(...acks.map((ack) => ack.latency));
    await recordTyping(
      testInfo,
      `relationship-${viewport.name}`,
      acks,
      slowest,
    );
    console.log(
      `Relationship typing: ${acks.length} keys, browser maximum ${slowest.toFixed(1)} ms; controller wall maximum ${Math.max(...delays).toFixed(1)} ms`,
    );
    await expect(composer).toHaveValue(draft);
    await summary.click();
    const rail = page.getByRole("region", { name: "Subagents" });
    await expect(rail.getByText("Question needs an answer")).toBeVisible();
    await rail.getByRole("button", { name: "1 finished" }).click();
    await expect(
      rail.getByRole("link", { name: /^Durable reviewer/ }),
    ).toHaveAttribute(
      "href",
      `/projects/${projectId}/sessions/${sessionId}/agents/late-child`,
    );
    const workerLink = rail.getByRole("link", {
      name: /^Inspect the release notes/,
    });
    const newTab = rail.getByRole("link", {
      name: /^Open Inspect the release notes/,
    });
    if (viewport.name === "phone") {
      await expect(newTab).toBeHidden();
      expect((await workerLink.boundingBox())?.height).toBeGreaterThanOrEqual(
        44,
      );
    } else {
      await expect(newTab).toBeVisible();
    }
    await page.mouse.move(0, 0);
    await recordUiCapture(page, `subagents-rail-${viewport.name}`, viewport);

    await workerLink.click();
    const returnLink = page.getByRole("link", {
      name: "Created by: Durable relationships",
    });
    await expect(returnLink).toHaveAttribute(
      "href",
      `/projects/${projectId}/sessions/${sessionId}`,
    );
    await expect(page.getByText("v0 session", { exact: true })).toBeVisible();
    await expect(composer).toBeVisible();
    await page.mouse.move(0, 0);
    await recordUiCapture(page, `subagent-creator-${viewport.name}`, viewport);
    // Preserve the visual evidence even when the input timing gate fails.
    expect(slowest).toBeLessThan(typingAckLimitMs());
  });
}
