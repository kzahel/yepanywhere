import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appBarrier } from "../native-provider/app-fixture.js";
import { nativeAppTestFixture } from "./fixture.js";

let fixture: Awaited<ReturnType<typeof nativeAppTestFixture>> | undefined;
afterEach(async (context) => {
  if (fixture && context.task.result?.state === "fail")
    console.info(await fixture.diagnostics());
  await fixture?.close();
  fixture = undefined;
});

/**
 * Claude renames a session's only transcript into a worktree's folder when the
 * session enters it (topics/session-identity.md). Only
 * the real CLI shows where it writes and where a resumed conversation works.
 */
describe.runIf(process.env.YEP_NATIVE_APP_TESTS === "1")(
  "a Claude session that enters a worktree",
  () => {
    it("stays listed and resumable, including after the worktree is deleted", {
      // About 6s on a local Linux x64 desktop (2026-12-03); not yet
      // measured on the slow CI hosts, where sibling app cases take up to
      // 37s, so it shares their 90s budget.
      timeout: 90_000,
    }, async (context) => {
      const f = await nativeAppTestFixture("claude", context);
      fixture = f;
      await f.ready();
      const worktree = join(f.project, ".claude", "worktrees", "wt");
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", f.project, ...args], {
          env: { ...f.env, GIT_CONFIG_NOSYSTEM: "1" },
          stdio: "ignore",
        });
      git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "init",
      );
      const stop = (sessionId: string) =>
        f.api(`/sessions/${sessionId}/terminate`, {});
      const detail = async (sessionId: string) =>
        JSON.stringify(
          await f.api(`/projects/${projectId}/sessions/${sessionId}`),
        );
      const listed = (sessionId: string, label: string) =>
        appBarrier(async () => {
          const body = await f.api(
            "/sessions?summaryMode=retained&includeArchived=true&limit=20",
          );
          const session = body.sessions?.find(
            (row: { id: string }) => row.id === sessionId,
          );
          return body.catalog?.refreshing === false && session
            ? { session, catalog: body.catalog }
            : false;
        }, label);
      /** Ask for the shell's directory; return what the tool reported. */
      const pwd = async () => {
        (await f.model.next()).tool("Bash", {
          command: "pwd",
          timeout: 1000,
          description: "Report the working folder",
        });
        const reported = await f.model.next();
        const { messages } = reported.body as {
          messages: Array<{ role: string }>;
        };
        return {
          turn: reported,
          output: JSON.stringify(
            messages.filter((message) => message.role === "user").at(-1),
          ),
        };
      };
      const transcriptFolders = async (sessionId: string) => {
        const projects = join(f.env.CLAUDE_CONFIG_DIR!, "projects");
        const folders = await readdir(projects);
        const held: string[] = [];
        for (const folder of folders)
          if (
            (await readdir(join(projects, folder))).includes(
              `${sessionId}.jsonl`,
            )
          )
            held.push(folder);
        return held;
      };

      const created = await f.create("WORKTREE_INPUT");
      const projectId = created.projectId;
      (await f.model.next()).tool("EnterWorktree", { name: "wt" });
      const entered = await pwd();
      expect(entered.output).toContain(worktree);
      entered.turn.finish("WORKTREE_REPLY");
      await appBarrier(
        async () =>
          (await detail(created.sessionId)).includes("WORKTREE_REPLY"),
        "live reply",
      );
      await stop(created.sessionId);
      expect(await transcriptFolders(created.sessionId)).toEqual([
        worktree.replace(/[^A-Za-z0-9]/g, "-"),
      ]);
      // Listing finds the moved transcript as the same session under its
      // saved project and follows the move, so the stopped session reads
      // its history through its binding alone.
      await appBarrier(async () => {
        await f.api(
          "/sessions?summaryMode=retained&includeArchived=true&limit=20",
        );
        return (await detail(created.sessionId)).includes("WORKTREE_REPLY");
      }, "saved reply read from the worktree's folder");
      const moved = await listed(created.sessionId, "listed after the move");
      expect(moved.session.projectId).toBe(projectId);
      expect(moved.catalog.refreshError).toBeUndefined();

      // Working in the worktree's project, then deleting the worktree,
      // leaves a recorded working folder that no longer exists.
      const { project: worktreeProject } = await f.api("/projects", {
        path: worktree,
      });
      await f.api(
        `/projects/${projectId}/sessions/${created.sessionId}/project`,
        { projectId: worktreeProject.id },
        "PUT",
      );
      git("worktree", "remove", "-f", "-f", worktree);

      // Claude continues a deleted worktree's conversation where it starts;
      // the session resumes in its saved project instead of being refused.
      await f.api(
        `/projects/${projectId}/sessions/${created.sessionId}/resume`,
        {
          message: "AFTER_DELETION",
          provider: "claude",
          mode: "bypassPermissions",
          recapMode: "off",
          promptSuggestionMode: "off",
        },
      );
      const resumed = await pwd();
      expect(resumed.output).toContain(f.project);
      expect(resumed.output).not.toContain(worktree);
      expect(JSON.stringify(resumed.turn.body)).toContain("WORKTREE_REPLY");
      resumed.turn.finish("RESUMED_REPLY");
      await appBarrier(
        async () => (await detail(created.sessionId)).includes("RESUMED_REPLY"),
        "reply after deletion",
      );
      const after = await listed(created.sessionId, "listed after deletion");
      expect(after.catalog.refreshError).toBeUndefined();
      await stop(created.sessionId);
      await f.close();
      expect(f.model.failures).toEqual([]);
    });
  },
);
