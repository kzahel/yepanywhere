import { test, expect } from "@playwright/test";
import { createPiCreationFixture } from "./support/pi-creation-fixture.js";
import { recordUiCapture, presentUiCaptures } from "./support/ui-capture.js";

test.setTimeout(90000);
test.skip(
  process.platform === "win32",
  "Owned native fixture is a POSIX executable",
);
test.afterAll(() => presentUiCaptures());
test("Pi local preserves public identity through native preflight, history and cold continuation", async ({
  browser,
}) => {
  const owned = await createPiCreationFixture(
    false,
    {},
    {
      serveBuiltClient: true,
    },
  );
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport: { width: 1000, height: 600 },
  });
  const page = await context.newPage();
  try {
    const origin = owned.server.baseUrl;
    await page.goto(
      `${origin}/new-session?projectId=${owned.projectId}&provider=pi&model=owned%2Ffixture`,
    );
    await page
      .locator("textarea[data-new-session-form-textarea]")
      .pressSequentially("OWNED_PI_CREATION_INPUT");
    const accepted = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname.endsWith("/session-creations"),
    );
    await page
      .getByRole("button", { name: "Start session", exact: true })
      .click();
    const response = await accepted;
    expect(response.status()).toBe(202);
    const receipt = await response.json(),
      path = `/projects/${owned.projectId}/sessions/${receipt.sessionId}`;
    await expect(page).toHaveURL(origin + path);
    await expect
      .poll(
        async () =>
          (await owned.requests()).filter((r) => r.type === "prompt").length,
      )
      .toBe(1);
    const detail = async () => (await owned.request(path)).json();
    const native = (await owned.requests()).find(
      (r) => r.type === "prompt",
    )!.nativeId;
    expect(native).not.toBe(receipt.sessionId);
    expect((await detail()).session.creation.delivery).not.toBe("consumed");
    await owned.releaseAck();
    await expect
      .poll(async () => (await detail()).session.creation.delivery)
      .toBe("consumed");
    await owned.releaseReply();
    await expect(
      page.getByText("OWNED_PI_CREATION_REPLY", { exact: true }).first(),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByText("OWNED_PI_CREATION_REPLY", { exact: true }).first(),
    ).toBeVisible();
    await owned.restart();
    await page.reload();
    await expect(
      page.getByText("OWNED_PI_CREATION_REPLY", { exact: true }).first(),
    ).toBeVisible();
    const input = page.locator("textarea[data-composer-input]").first();
    await input.pressSequentially("OWNED_PI_CONTINUATION_INPUT");
    await input.press("Enter");
    await expect(
      page.getByText("OWNED_PI_CONTINUED_REPLY", { exact: true }).first(),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByText("OWNED_PI_CONTINUED_REPLY", { exact: true }).first(),
    ).toBeVisible();
    await expect(page).toHaveURL(
      `${origin}/projects/${owned.projectId}/sessions/pi/${native}`,
    );
    await expect(
      page.getByText("OWNED_PI_CREATION_REPLY", { exact: true }).first(),
    ).toBeVisible();
    const rows = await owned.requests();
    const launches = rows.filter((r) => r.op === "launch" && !r.noSession);
    expect(launches.filter((r) => !r.resumed)).toHaveLength(1);
    expect(launches.every((r) => r.nativeId === native)).toBe(true);
    expect(rows.filter((r) => r.type === "prompt")).toHaveLength(2);
    expect(
      (await owned.request(`/projects/${owned.projectId}/sessions/${native}`))
        .status,
    ).toBe(404);
    const ids = (
      await (
        await owned.request(`/projects/${owned.projectId}/sessions`)
      ).json()
    ).sessions.map((s: { id: string }) => s.id);
    expect(ids.filter((id: string) => id === receipt.sessionId)).toHaveLength(
      1,
    );
    expect(ids).not.toContain(native);
    await recordUiCapture(page, "pi-creation-desktop");
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(
      page.getByText("OWNED_PI_CONTINUED_REPLY", { exact: true }).first(),
    ).toBeVisible();
    await recordUiCapture(page, "pi-creation-phone");
  } finally {
    await context.close();
    await owned.close();
  }
});

test("Pi hosted preserves public identity through native preflight, history and cold continuation", async () => {
  const owned = await createPiCreationFixture(true);
  try {
    const endpoint = `/projects/${owned.projectId}/session-creations`;
    const response = await owned.request(endpoint, {
      requestId: "owned-pi-hosted",
      provider: "pi",
      model: "owned/fixture",
      message: "OWNED_PI_CREATION_INPUT",
    });
    expect(response.status).toBe(202);
    const receipt = await response.json();
    const path = `/projects/${owned.projectId}/sessions/${receipt.sessionId}`;
    const detail = async () => (await owned.request(path)).json();
    await expect
      .poll(
        async () =>
          (await owned.requests()).filter((r) => r.type === "prompt").length,
      )
      .toBe(1);
    const native = (await owned.requests()).find(
      (r) => r.type === "prompt",
    )!.nativeId;
    expect(native).not.toBe(receipt.sessionId);
    expect((await detail()).session.creation.delivery).not.toBe("consumed");
    await owned.releaseAck();
    await expect
      .poll(async () => (await detail()).session.creation.delivery)
      .toBe("consumed");
    await owned.releaseReply();
    await expect
      .poll(async () => JSON.stringify((await detail()).messages))
      .toContain("OWNED_PI_CREATION_REPLY");
    await owned.restart();
    expect(JSON.stringify((await detail()).messages)).toContain(
      "OWNED_PI_CREATION_REPLY",
    );
    const resumed = await owned.request(`${path}/resume`, {
      message: "OWNED_PI_CONTINUATION_INPUT",
    });
    expect(resumed.status).toBe(200);
    await expect
      .poll(async () => JSON.stringify((await detail()).messages))
      .toContain("OWNED_PI_CONTINUED_REPLY");
    const rows = await owned.requests();
    const launches = rows.filter((r) => r.op === "launch" && !r.noSession);
    expect(launches.filter((r) => !r.resumed)).toHaveLength(1);
    expect(launches.every((r) => r.nativeId === native)).toBe(true);
    expect(rows.filter((r) => r.type === "prompt")).toHaveLength(2);
    expect(
      (await owned.request(`/projects/${owned.projectId}/sessions/${native}`))
        .status,
    ).toBe(404);
    const ids = (
      await (
        await owned.request(`/projects/${owned.projectId}/sessions`)
      ).json()
    ).sessions.map((s: { id: string }) => s.id);
    expect(ids.filter((id: string) => id === receipt.sessionId)).toHaveLength(
      1,
    );
    expect(ids).not.toContain(native);
  } finally {
    await owned.close();
  }
});

for (const refusal of [false, true])
  test(`Pi ${refusal ? "preflight refusal" : "owner loss before preflight"} preserves input without replay`, async () => {
    const owned = await createPiCreationFixture(
      false,
      refusal ? { YEP_E2E_PI_REFUSE: "1" } : {},
    );
    try {
      const body = {
        requestId: "owned-pi-unconfirmed",
        provider: "pi",
        model: "owned/fixture",
        message: "OWNED_UNCONFIRMED_PI",
      };
      const endpoint = `/projects/${owned.projectId}/session-creations`;
      const response = await owned.request(endpoint, body);
      expect(response.status).toBe(202);
      const receipt = await response.json(),
        path = `/projects/${owned.projectId}/sessions/${receipt.sessionId}`;
      await expect
        .poll(
          async () =>
            (await owned.requests()).filter((r) => r.type === "prompt").length,
        )
        .toBe(1);
      expect(
        (await (await owned.request(path)).json()).session.creation.delivery,
      ).not.toBe("consumed");
      await owned.crashServer();
      await owned.restart();
      const d = await (await owned.request(path)).json();
      expect(d.session.id).toBe(receipt.sessionId);
      expect(d.session.initialPrompt).toBe(body.message);
      expect(d.session.creation.delivery).toBe("uncertain");
      expect(
        (await owned.request(path + "/resume", { message: "must refuse" }))
          .status,
      ).toBe(409);
      expect(
        (await (await owned.request(endpoint, body)).json()).sessionId,
      ).toBe(receipt.sessionId);
      expect(
        (await owned.requests()).filter((r) => r.type === "prompt"),
      ).toHaveLength(1);
    } finally {
      await owned.close();
    }
  });

// Native store-layout containment checks (`outside`, `root`, `deep`) are
// covered in packages/server/test/sessions/session-identity-pi-store-layout.test.ts.
