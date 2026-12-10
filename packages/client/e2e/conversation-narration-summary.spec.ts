import type { Page } from "@playwright/test";
import {
  type PublicSessionShareResponse,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

const projectId = toUrlProjectId("/project");
const timestamp = "2026-12-10T01:50:00.000Z";
const DESKTOP = { width: 1000, height: 600 };
const PHONE = { width: 375, height: 812 };

const THINKING_SIGNATURE =
  "CAQStggKEAgUGAI4AUIIdGhpbmtpbmcSDKQ8Q92GcBkuo5pSOhoMVwgwVB4O";
const NARRATION_SIGNATURE =
  "CAQS/QcKEQgUGAI4AUIJbmFycmF0aW9uEgxnucQnHV7+xC5estcaDGctSwI3";

function toolPair(index: number, command: string) {
  return [
    {
      id: `assistant-tool-${index}`,
      type: "assistant",
      timestamp,
      content: [
        {
          type: "tool_use",
          id: `tool-${index}`,
          name: "Bash",
          input: { command },
        },
      ],
    },
    {
      id: `result-${index}`,
      type: "user",
      timestamp,
      content: [
        {
          type: "tool_result",
          tool_use_id: `tool-${index}`,
          content: "ok",
        },
      ],
    },
  ];
}

function buildShare(): PublicSessionShareResponse {
  const messages = [
    {
      id: "user-1",
      type: "user",
      timestamp,
      content: "Why are Codex session rescans taking so long after restart?",
    },
    ...toolPair(1, "rg -n FileWatcher packages/server/src/watcher"),
    {
      id: "assistant-regular-thinking",
      type: "assistant",
      timestamp,
      content: [
        {
          type: "thinking",
          thinking:
            "Checking the watcher epoch and cache invalidation path before running a probe.",
          signature: THINKING_SIGNATURE,
        },
      ],
    },
    {
      id: "assistant-narration-1",
      type: "assistant",
      timestamp,
      staysIfReplyIsCut: true,
      content: [
        {
          type: "thinking",
          thinking:
            "Agreed on the thundering herd: `/api/sessions?limit=50` timed out at 60 s, five minutes after restart, so it's still live. I'm implementing fixes 1 and 2 now, after first checking which route the stuck sidebar is waiting on.",
          signature: NARRATION_SIGNATURE,
          _html:
            "<p>Agreed on the thundering herd: <code>/api/sessions?limit=50</code> timed out at 60 s, five minutes after restart, so it&#39;s still live. I&#39;m implementing fixes 1 and 2 now, after first checking which route the stuck sidebar is waiting on.</p>",
        },
      ],
    },
    ...toolPair(2, "tsx /tmp/watch-probe.mts ~/.codex/sessions"),
    {
      id: "assistant-narration-2",
      type: "assistant",
      timestamp,
      staysIfReplyIsCut: true,
      content: [
        {
          type: "thinking",
          thinking:
            "I'm tracing the Codex rescans down to two suspects, a watcher that never gets trusted or a cache invalidated on each project listing, and I'm running a direct watcher experiment to tell them apart.",
          signature: NARRATION_SIGNATURE,
          _html:
            "<p>I&#39;m tracing the Codex rescans down to two suspects, a watcher that never gets trusted or a cache invalidated on each project listing, and I&#39;m running a direct watcher experiment to tell them apart.</p>",
        },
      ],
    },
    ...toolPair(3, "pnpm --filter @yep-anywhere/server test"),
    {
      id: "assistant-final",
      type: "assistant",
      timestamp,
      content: [
        {
          type: "text",
          text: "Found it: the Codex watcher was starting with an unnormalized symlink path, so every listing invalidated the cache. Fixed and verified.",
          _html:
            "<p>Found it: the Codex watcher was starting with an unnormalized symlink path, so every listing invalidated the cache. Fixed and verified.</p>",
        },
      ],
    },
  ];

  return {
    share: {
      mode: "live",
      title: "Codex rescan investigation",
      createdAt: timestamp,
      updatedAt: timestamp,
      source: {
        projectId,
        sessionId: "narration-demo",
        projectName: "yepanywhere",
        provider: "claude",
      },
    },
    session: {
      id: "narration-demo",
      projectId,
      provider: "claude",
      title: "Codex rescan investigation",
      fullTitle: "Codex rescan investigation",
      createdAt: timestamp,
      updatedAt: timestamp,
      messageCount: messages.length,
      ownership: { owner: "none" },
      messages: messages.map((message) => ({
        ...message,
        uuid: message.id,
        message: { role: message.type, content: message.content },
      })) as PublicSessionShareResponse["session"]["messages"],
    },
  };
}

async function openShare(page: Page, remotePreviewURL: string) {
  await page.routeWebSocket("wss://share-relay.test/ws", (socket) => {
    socket.onMessage((wire) => {
      const message = JSON.parse(String(wire));
      if (message.type === "client_connect") {
        socket.send(JSON.stringify({ type: "client_connected" }));
        return;
      }
      socket.send(
        JSON.stringify({
          type: "response",
          id: message.id,
          status: 200,
          headers: { "content-type": "application/json" },
          body: buildShare(),
        }),
      );
    });
  });
  await page.addInitScript(() => {
    history.replaceState(
      null,
      "",
      "/share/public-secret?h=owner&r=wss%3A%2F%2Fshare-relay.test%2Fws",
    );
  });
  await page.goto(`${remotePreviewURL}/remote.html`);
  await expect(page.locator("[data-text-block-progress-summary]")).toHaveCount(
    2,
  );
}

test("Claude narration progress summaries peek through Conversation view with static text-final hourglass", async ({
  page,
  remotePreviewURL,
}) => {
  await page.setViewportSize(DESKTOP);
  await openShare(page, remotePreviewURL);

  // Both narration blocks peek through as prose with the static hourglass marker;
  // the ordinary final reply has no marker; regular thinking stays collapsed.
  await expect(page.locator("[data-text-block-progress-summary]")).toHaveCount(
    2,
  );
  await expect(
    page.getByText("Agreed on the thundering herd:", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText("I'm tracing the Codex rescans", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText("Found it: the Codex watcher was starting", {
      exact: false,
    }),
  ).toBeVisible();

  await recordUiCapture(page, "narration-summary-desktop");

  await page.setViewportSize(PHONE);
  await expect(page.locator("[data-text-block-progress-summary]")).toHaveCount(
    2,
  );
  await recordUiCapture(page, "narration-summary-phone");
});
