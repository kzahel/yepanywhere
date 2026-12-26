import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { e2ePaths, expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

const projectPath = join(e2ePaths.tempDir, "source-control-toolbar-project");
const fileName =
  "claude-gateway-process-start-and-output-collector-with-an-intentionally-long-layout-name-that-wraps-at-medium-width.ts";
const relativePath = `src/${fileName}`;
const filePath = join(projectPath, relativePath);
const projectId = Buffer.from(projectPath).toString("base64url");

test.use({ serviceWorkers: "block" });

// Global setup creates and registers the committed project before the server
// assembles its inventory. This idempotent write supplies the dirty projection.
test.beforeAll(({ workerServer }) => {
  void workerServer;
  writeFileSync(filePath, "export const toolbarLayoutFixture = true;\n");
});

async function capture(page: Page, name: string) {
  await recordUiCapture(page, name);
}

async function narrowDetailPane(toolbar: Locator, splitter: Locator) {
  for (let step = 0; step < 30; step += 1) {
    const box = await toolbar.boundingBox();
    if (box && box.width < 500) return;
    await splitter.press("ArrowRight");
  }
  expect((await toolbar.boundingBox())?.width).toBeLessThan(500);
}

test("narrow diff panes keep wrapping identity and controls separate", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1200, height: 600 });
  await page.goto(
    `${baseURL}/git-status?projectId=${projectId}&worktreeFile=${encodeURIComponent(relativePath)}`,
  );

  const toolbar = page.locator("[data-source-diff-toolbar]");
  const identity = toolbar.locator("[data-source-diff-identity]");
  const title = identity.locator("[data-source-preview-title]");
  const splitter = page
    .locator("[data-source-splitter=files] [data-source-splitter-edge=top]")
    .first();
  // The pane shows a toolbar with no diff controls while it loads the diff, and
  // replaces it when the diff arrives. Measure the one that stays.
  await expect(page.locator("[data-diff-line]").first()).toBeVisible();
  await expect(toolbar.locator("[data-diff-context-buttons]")).toBeVisible();
  await expect(toolbar).toBeVisible();
  await expect(title).toHaveText(fileName);
  await expect(splitter).toBeVisible();
  await narrowDetailPane(toolbar, splitter);

  const identityBox = await identity.boundingBox();
  const controlBoxes = await toolbar
    .locator("[data-diff-context-buttons], [data-source-preview-actions]")
    .evaluateAll((groups) =>
      groups.map((group) => {
        const box = group.getBoundingClientRect();
        return {
          bottom: box.bottom,
          top: box.top,
          left: box.left,
          right: box.right,
        };
      }),
    );
  expect(identityBox).not.toBeNull();
  expect(controlBoxes.length).toBeGreaterThan(0);
  const toolbarBox = await toolbar.boundingBox();
  if (!identityBox || !toolbarBox) throw new Error("Missing viewer header");
  // The shared viewer header places identity first and greedily wraps actions.
  // Controls may sit beside it or below it, but never overlap or escape it.
  for (const box of controlBoxes) {
    expect(
      box.left >= identityBox.x + identityBox.width - 0.5 ||
        box.top >= identityBox.y + identityBox.height - 0.5,
    ).toBe(true);
    expect(box.left).toBeGreaterThanOrEqual(toolbarBox.x - 0.5);
    expect(box.right).toBeLessThanOrEqual(
      toolbarBox.x + toolbarBox.width + 0.5,
    );
  }
  await expect
    .poll(() =>
      title.evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        overflowWrap: getComputedStyle(element).overflowWrap,
        whiteSpace: getComputedStyle(element).whiteSpace,
      })),
    )
    .toMatchObject({ overflowWrap: "anywhere", whiteSpace: "normal" });
  expect((await title.boundingBox())?.height).toBeGreaterThan(20);
  await capture(page, "source-control-toolbar-desktop-1200x600");

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText(fileName);
  await expect(
    page.getByRole("dialog").locator("[data-diff-line]").first(),
  ).toBeVisible();
  await capture(page, "source-control-toolbar-mobile-375x812");
});

test("the header fits the project, its worktrees and the branch at every width", async ({
  page,
  baseURL,
}) => {
  const worktreePath = `${projectPath}-with-a-long-worktree-name`;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", projectPath, ...args], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const longBranch = (name: string) =>
    `feature/an-intentionally-long-branch-name-for-the-header-${name}`;
  const own = git("branch", "--show-current");
  const project = page.locator("[data-project-selector]");
  const switcher = page.getByTestId("source-worktree-selector");
  const status = page.getByText("Dirty", { exact: true });

  /** Checks that the items stand apart, in order; returns the first's widths. */
  const layOut = async (items: Locator[], name: string) => {
    const widths: number[] = [];
    for (const width of [481, 560, 640, 760, 1000]) {
      await page.setViewportSize({ width, height: 700 });
      const boxes = await Promise.all(
        items.map(async (item) => (await item.boundingBox())!),
      );
      for (const [index, box] of boxes.entries())
        expect(
          box.x + box.width,
          `item ${index} of ${name} at ${width}px`,
        ).toBeLessThan((boxes[index + 1]?.x ?? width) + 1);
      widths.push(boxes[0]!.width);
      await capture(page, `source-control-header-${name}-${width}x700`);
    }
    return widths;
  };
  const branchLink = (branch: string) =>
    page.getByRole("link", { name: branch });

  git("branch", "-m", longBranch("own"));
  try {
    await page.goto(`${baseURL}/git-status?projectId=${projectId}`);
    await expect(branchLink(longBranch("own"))).toBeVisible();
    await expect(status).toBeVisible();
    await expect(switcher).toHaveCount(0);
    const alone = await layOut(
      [project, branchLink(longBranch("own")), status],
      "alone",
    );

    git("worktree", "add", "-q", "-b", longBranch("other"), worktreePath);
    writeFileSync(join(worktreePath, "new.txt"), "new\n");
    await page.reload();
    await switcher.click();
    await page.getByRole("menuitemradio", { name: /long-worktree/ }).click();
    await expect(branchLink(longBranch("other"))).toBeVisible();
    await expect(status).toBeVisible();
    // The project keeps its width; the selector and the branch give way.
    expect(
      await layOut(
        [project, switcher, branchLink(longBranch("other")), status],
        "worktree",
      ),
    ).toEqual(alone);
  } finally {
    git("worktree", "prune");
    if (git("worktree", "list").includes(worktreePath))
      git("worktree", "remove", "--force", worktreePath);
    git("branch", "-m", longBranch("own"), own);
  }
});
