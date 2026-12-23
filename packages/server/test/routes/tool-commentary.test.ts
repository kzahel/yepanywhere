import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
  SUPERUSER,
} from "../../src/auth/principal.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createToolCommentaryRoutes } from "../../src/routes/tool-commentary.js";

describe("tool commentary rendering", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ya-commentary-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true });
  });

  function routes() {
    const id = toUrlProjectId(directory);
    return {
      id,
      app: createToolCommentaryRoutes({
        scanner: {
          getProject: async (key: string) =>
            key === id ? { path: directory } : null,
        } as ProjectScanner,
      }),
    };
  }

  it("uses assistant Markdown for links, math, local media, and sanitization", async () => {
    await writeFile(join(directory, "report.md"), "# Report");
    const { id, app } = routes();
    const response = await app.request(`/${id}/tool-commentary/render`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        texts: [
          "**Done** [report](./report.md) \\(x^2\\)",
          "<script>alert(1)</script>![plot](./plot.png)",
        ],
      }),
    });
    expect(response.status).toBe(200);
    const { html } = await response.json();
    expect(html[0]).toContain("<strong>Done</strong>");
    expect(html[0]).toContain("katex");
    expect(html[0]).toContain("report.md");
    expect(html[1]).not.toContain("<script>");
    expect(html[1]).toContain("plot.png");
  });

  it("looks up host paths in the text for the superuser only", async () => {
    const outside = join(directory, "outside.txt");
    await writeFile(outside, "secret");
    const project = join(directory, "project");
    await mkdir(project);
    const id = toUrlProjectId(project);
    const commentary = createToolCommentaryRoutes({
      scanner: {
        getProject: async (key: string) =>
          key === id ? { path: project } : null,
      } as ProjectScanner,
      resolveAbsoluteFilePaths: async (paths) =>
        new Set(paths.filter((path) => path === outside)),
    });
    const render = async (principal: Principal, text: string) => {
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set(PRINCIPAL_VARIABLE as never, principal as never);
        await next();
      });
      app.route("/", commentary);
      const response = await app.request(`/${id}/tool-commentary/render`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ texts: [text] }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { html: string[] }).html[0];
    };

    // The superuser goes first, so a shared render cache cannot leak the link.
    const limitedUser = { kind: "limited" } as Principal;
    const mention = `Wrote ${outside} today`;
    expect(await render(SUPERUSER, mention)).toContain("<a ");
    const limited = await render(limitedUser, mention);
    expect(limited).toContain(outside);
    expect(limited).not.toContain("<a ");

    // An extensionless image is looked up to find its extension.
    const images = `![a](../pic) ![b](${join(directory, "pic")}) ![c](own)`;
    await writeFile(join(project, "own.png"), "png");
    const before = await render(limitedUser, images);
    await writeFile(join(directory, "pic.png"), "png");
    expect(await render(SUPERUSER, images)).toContain("pic.png");
    expect(await render(limitedUser, images)).toBe(before);
    expect(before).toContain("own.png");
  });

  it("follows no symlink out of the project for a limited user", async () => {
    const project = join(directory, "project");
    await mkdir(project);
    await writeFile(join(directory, "pic.png"), "png");
    await symlink(directory, join(project, "escape"), "junction");
    await symlink(join(directory, "pic.png"), join(project, "live.png"));
    await symlink(join(directory, "gone.png"), join(project, "dead.png"));
    const id = toUrlProjectId(project);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set(PRINCIPAL_VARIABLE as never, { kind: "limited" } as never);
      await next();
    });
    app.route(
      "/",
      createToolCommentaryRoutes({
        scanner: {
          getProject: async () => ({ path: project }),
        } as unknown as ProjectScanner,
      }),
    );
    const response = await app.request(`/${id}/tool-commentary/render`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        texts: ["![](escape/pic)", "![](live)", "![](dead)"],
      }),
    });
    const { html } = (await response.json()) as { html: string[] };
    expect(html[0]).not.toContain("pic.png");
    // A link's own name is the project's; whether its target exists is not.
    expect(html[1]?.replaceAll("live", "dead")).toBe(html[2]);
  });

  it("rejects malformed and oversized requests", async () => {
    const { id, app } = routes();
    for (const body of [
      "{",
      JSON.stringify({ texts: [] }),
      JSON.stringify({ texts: Array(33).fill("text") }),
    ]) {
      expect(
        (
          await app.request(`/${id}/tool-commentary/render`, {
            method: "POST",
            body,
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await app.request(`/${id}/tool-commentary/render`, {
          method: "POST",
          body: JSON.stringify({ texts: ["x".repeat(65536)] }),
        })
      ).status,
    ).toBe(413);
  });
});
