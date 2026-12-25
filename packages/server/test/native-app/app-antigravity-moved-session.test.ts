import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { apiCommand } from "../support/api-command-request.js";
import { nativeAppTestFixture } from "./fixture.js";

/**
 * Antigravity continues a conversation only in the folder it started in.
 * Filing the session under another project in YA is a label, so a stopped
 * session still resumes in that first folder, which only the real provider's
 * own shell can report (topics/session-identity.md).
 */
it.runIf(process.env.YEP_NATIVE_APP_TESTS === "1")(
  "resumes a session filed under another project in the folder it started in",
  { timeout: 30_000 },
  async (context) => {
    const app = await nativeAppTestFixture("antigravity", context, {
      agentApiManagement: true,
    });
    await app.ready();
    const elsewhere = join(app.root, "elsewhere");
    await mkdir(elsewhere);
    const { project: other } = await app.api("/projects", { path: elsewhere });
    const { sessionId, projectId } = await app.create("MOVED_INPUT");
    (await app.model.next()).finish("MOVED_REPLY");

    const v0 = `${app.baseUrl}/v0/servers/self/sessions/${sessionId}`;
    const saved = async () => {
      const response = await fetch(v0, { signal: AbortSignal.timeout(5000) });
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json();
    };
    const settled = async (text: string) => {
      await expect
        .poll(
          async () =>
            JSON.stringify(
              await app.api(`/projects/${other.id}/sessions/${sessionId}`),
            ),
          { timeout: 5000 },
        )
        .toContain(text);
      await expect.poll(async () => (await saved()).state).toBe("idle");
      await app.api(`/sessions/${sessionId}/terminate`, {});
    };
    /** Ask the resumed conversation's own shell where it works. */
    const reportsFirstFolder = async (prompt: string, reply: string) => {
      const turn = await app.model.next();
      expect(JSON.stringify(turn.body)).toContain(prompt);
      expect(JSON.stringify(turn.body)).toContain("MOVED_REPLY");
      turn.tool("run_command", {
        CommandLine: 'echo "WORKS_IN=$(pwd)="',
        WaitMsBeforeAsync: 5000,
        toolSummary: "Report the working folder",
      });
      const reported = await app.model.next();
      expect(JSON.stringify(reported.body)).toContain(
        `WORKS_IN=${app.project}=`,
      );
      reported.finish(reply);
      await settled(reply);
      expect((await saved()).projectId).toBe(other.id);
    };

    await app.api(
      `/projects/${projectId}/sessions/${sessionId}/project`,
      { projectId: other.id },
      "PUT",
    );
    await settled("MOVED_REPLY");

    const resume = (message: string) =>
      app.api(`/projects/${other.id}/sessions/${sessionId}/resume`, {
        message,
        provider: "antigravity",
        mode: "bypassPermissions",
      });
    await resume("MOVED_APP_RESUME");
    await reportsFirstFolder("MOVED_APP_RESUME", "MOVED_APP_DONE");

    const resumeV0 = async (prompt: string) => {
      const request = apiCommand({ prompt, requestId: crypto.randomUUID() });
      return fetch(`${v0}/resume`, {
        ...request,
        method: "POST",
        headers: { ...request.headers, "X-Yep-Anywhere": "true" },
        signal: AbortSignal.timeout(5000),
      });
    };
    const accepted = await resumeV0("MOVED_V0_RESUME");
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    await reportsFirstFolder("MOVED_V0_RESUME", "MOVED_V0_DONE");

    // The project it is filed under still exists; the folder it needs is gone.
    await rm(app.project, { recursive: true });
    await expect(resume("MOVED_WITHOUT_FOLDER")).rejects.toThrow(
      /409 .*project-folder-missing/,
    );
    expect(app.model.failures).toEqual([]);
  },
);
