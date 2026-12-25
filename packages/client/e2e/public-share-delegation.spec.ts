import {
  type PublicSessionShareResponse,
  type PublicShareDelegationMember,
  type PublicShareHistory,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture";

const at = "2026-12-25T00:00:00.000Z";
const members: PublicShareDelegationMember[] = [
  {
    key: "root",
    kind: "root",
    title: "Find the slow import",
    projectName: "Shop",
    state: "idle",
  },
  {
    key: "worker",
    kind: "worker",
    parentKey: "root",
    title: "Profile the importer on last night's catalogue",
    projectName: "Importer",
    state: "working",
  },
  {
    key: "child",
    kind: "subagent",
    parentKey: "root",
    title: "Read the schema",
    projectName: "Shop",
    state: "waiting",
    toolUseId: "launch",
  },
];

type Row = PublicSessionShareResponse["session"]["messages"][number];

function turn(key: string, index: number): Row[] {
  const row = (role: "user" | "assistant", content: string) =>
    ({
      type: role,
      uuid: `${key}-${role}-${index}`,
      timestamp: at,
      message: { role, content },
    }) as Row;
  return [
    row("user", `${key} question ${index}`),
    row("assistant", `${key} answer ${index}. ${"More detail. ".repeat(60)}`),
  ];
}

const turns = (key: string, from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => turn(key, from + i)).flat();

/** Turns 20 to 39 open first; the page before them reaches the start. */
function reply(params: URLSearchParams): PublicSessionShareResponse {
  const key = params.get("member") ?? "root";
  const older = params.get("beforeMessageId") === "older";
  const messages = params.get("afterMessageId")
    ? []
    : older
      ? turns(key, 0, 20)
      : turns(key, 20, 40);
  const history: PublicShareHistory =
    older || params.get("afterMessageId")
      ? { total: 80 }
      : { olderCursor: "older", total: 80 };
  const projectId = toUrlProjectId(`/${key}`);
  const member = members.find((candidate) => candidate.key === key)!;
  return {
    share: {
      mode: "live",
      title: member.title,
      createdAt: at,
      updatedAt: at,
      activeViewerCount: 1,
      source: {
        projectId,
        sessionId: key,
        projectName: member.projectName,
        provider: "claude",
      },
      delegation: { currentKey: key, members },
      history,
    },
    session: {
      id: key,
      projectId,
      provider: "claude",
      title: member.title,
      fullTitle: member.title,
      createdAt: at,
      updatedAt: at,
      messageCount: 80,
      ownership: { owner: "none" },
      messages,
    },
  };
}

for (const viewport of [
  { width: 1000, height: 600 },
  { width: 375, height: 812 },
]) {
  test(`a reader returns to the same place after following a worker (${viewport.width}px)`, async ({
    page,
    remotePreviewURL,
  }) => {
    await page.routeWebSocket("wss://share-relay.test/ws", (socket) => {
      socket.onMessage((wire) => {
        const message = JSON.parse(String(wire));
        socket.send(
          JSON.stringify(
            message.type === "client_connect"
              ? { type: "client_connected" }
              : {
                  type: "response",
                  id: message.id,
                  status: 200,
                  headers: { "content-type": "application/json" },
                  body: reply(
                    new URL(message.path, "http://share.test").searchParams,
                  ),
                },
          ),
        );
      });
    });
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      history.replaceState(
        null,
        "",
        "/share/public-secret?h=owner&r=wss%3A%2F%2Fshare-relay.test%2Fws",
      );
    });
    await page.goto(`${remotePreviewURL}/remote.html`);
    const scroller = page.locator("[data-public-share-scroll]");
    const boss = page.locator('[data-public-share-pane="root"]');

    // Older pages arrive above what is being read, without moving it.
    await expect(boss.getByText(/root answer 39\./)).toBeVisible();
    // A wheel, as only a reader's own gesture stops following the live end.
    await scroller.hover();
    await page.mouse.wheel(0, -100_000);
    await expect(
      boss.getByText("root question 5", { exact: true }),
    ).toHaveCount(1);
    await expect(
      boss.getByText("root question 20", { exact: true }),
    ).toBeInViewport();

    const reading = boss.getByText("root question 24", { exact: true });
    await reading.scrollIntoViewIfNeeded();
    await expect(reading).toBeInViewport();
    // The scroll settles and is recorded before the reader leaves.
    await page.waitForTimeout(400);
    const before = Math.round((await reading.boundingBox())!.y);

    await page.getByRole("button", { name: "Delegated work (2)" }).click();
    await expect(
      page.getByRole("menuitem", { name: /Profile the importer/ }),
    ).toBeVisible();
    await recordUiCapture(page, `share-members-${viewport.width}`, viewport);
    await page.getByRole("menuitem", { name: /Profile the importer/ }).click();
    await expect(page.getByText(/worker answer 39\./)).toBeInViewport();
    await recordUiCapture(page, `share-worker-${viewport.width}`, viewport);

    // The browser's own Back is the likeliest way home.
    await page.goBack();
    await expect(reading).toBeInViewport();
    expect(Math.abs((await reading.boundingBox())!.y - before)).toBeLessThan(3);

    // Search opens from a tap, stays on screen while the transcript scrolls,
    // and is still there after another visit to the worker.
    await page.getByRole("button", { name: "Search transcript" }).click();
    const search = page.getByPlaceholder("reverse search");
    await expect(search).toBeFocused();
    await search.pressSequentially("question 3");
    await expect(search).toHaveValue("question 3");
    // The floating buttons would otherwise cover the panel's own controls.
    await expect(
      page.getByRole("button", { name: "Search transcript" }),
    ).toBeHidden();
    await scroller.evaluate((node) => node.scrollBy(0, -200));
    await expect(search).toBeInViewport();
    await recordUiCapture(page, `share-search-${viewport.width}`, viewport);
    await page.goForward();
    await expect(page.getByText(/worker answer 39\./)).toBeInViewport();
    await expect(search).toBeHidden();
    await page
      .getByRole("link", { name: "Back to Find the slow import" })
      .click();
    await expect(search).toBeVisible();
    await expect(search).toHaveValue("question 3");
  });
}
