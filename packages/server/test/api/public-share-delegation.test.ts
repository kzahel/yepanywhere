import type {
  PublicSessionSharePublicMetadata,
  PublicSessionShareResponse,
} from "@yep-anywhere/shared";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PublicShareService } from "../../src/services/PublicShareService.js";
import { workerMemberKey } from "../../src/services/public-share-members.js";
import type { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { encodeProjectId } from "../../src/supervisor/types.js";
import { createTestSessionMetadataService } from "../utils/session-metadata-database.js";
import { createApp } from "../setup/create-app.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";

const AT = "2026-12-01T00:00:00.000Z";

it("opens the subagents Claude's own records place under a shared session", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ya-share-deleg-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const projectsDir = join(root, "claude");
  const native = join(projectsDir, project.replace(/[/\\:.]/g, "-"));
  await mkdir(join(project, "docs"), { recursive: true });
  await writeFile(join(project, "docs", "found.md"), "what it found\n");
  await writeFile(join(project, "docs", "other.md"), "not shown\n");

  const line = (
    sessionId: string,
    uuid: string,
    type: "user" | "assistant",
    text: string,
    extra: object = {},
  ) =>
    `${JSON.stringify({
      type,
      uuid,
      parentUuid: null,
      sessionId,
      cwd: project,
      timestamp: AT,
      message: { role: type, content: [{ type: "text", text }] },
      ...extra,
    })}\n`;
  const session = async (id: string, text: string) => {
    await mkdir(join(native, id, "subagents"), { recursive: true });
    await writeFile(
      join(native, `${id}.jsonl`),
      line(id, `${id}-u`, "user", "Look into it") +
        line(id, `${id}-a`, "assistant", text, { parentUuid: `${id}-u` }),
    );
  };
  const agent = async (parent: string, id: string, text: string) => {
    const file = join(native, parent, "subagents", `agent-${id}`);
    const extra = { isSidechain: true, agentId: id };
    await writeFile(
      `${file}.jsonl`,
      line(parent, `${id}-u`, "user", "Go", extra) +
        line(parent, `${id}-a`, "assistant", text, {
          ...extra,
          parentUuid: `${id}-u`,
        }),
    );
    await writeFile(
      `${file}.meta.json`,
      JSON.stringify({
        description: `Task ${id}`,
        toolUseId: `call-${id}`,
        agentType: "Explore",
        spawnDepth: 1,
      }),
    );
  };
  // The shared session names an agent that belongs to a different session.
  await session("shared", "Launched aone. See also agent-bone.");
  await session("private", "Launched bone.");
  await agent("shared", "aone", "Wrote `docs/found.md`.");
  await agent("private", "bone", "private finding");

  const publicShareService = new PublicShareService({
    dataDir: join(root, "shares"),
  });
  await publicShareService.initialize();
  // Another session sent the shared one its request.
  const sessionMetadataService = createTestSessionMetadataService(
    join(root, "metadata"),
  );
  await sessionMetadataService.initialize();
  await sessionMetadataService.recordNonHumanUserTurn("shared", {
    messageId: "shared-u",
    timestamp: AT,
    sourceSessionId: "private",
  });
  const { app } = createApp({
    sessionMetadataService,
    provider: new ScriptedClaudeProvider(),
    projectsDir,
    publicShareService,
    serverSettingsService: {
      getSetting: (key: string) =>
        key === "publicSharesEnabled" ? true : undefined,
      getSettings: () => ({ hostProcessObservabilityEnabled: false }),
      onSettingsChanged: () => () => {},
    } as unknown as ServerSettingsService,
  });
  const source = {
    projectId: encodeProjectId(project),
    sessionId: "shared",
    provider: "claude" as const,
  };
  const worker = {
    key: workerMemberKey({ ...source, sessionId: "private" }),
    title: "Sender",
    source: { ...source, sessionId: "private" },
  };
  const { secret } = await publicShareService.createShare({
    mode: "live",
    title: "Delegated",
    source,
    selection: { includeSubagents: true, workers: [worker] },
  });
  const read = (suffix: string, member?: string) =>
    app.request(
      `/public-api/shares/${secret}${suffix}${member ? `${suffix.includes("?") ? "&" : "?"}member=${member}` : ""}`,
    );
  const listed = async () => {
    const response = await read("/metadata");
    expect(response.status).toBe(200);
    const { delegation } =
      (await response.json()) as PublicSessionSharePublicMetadata;
    return delegation?.members ?? [];
  };

  await expect.poll(async () => (await listed()).length).toBe(4);
  const [parent, sender, child, workerChild] = await listed();
  expect(workerChild).toMatchObject({
    parentKey: worker.key,
    title: "Task bone",
  });
  expect(await (await read("", workerChild!.key)).text()).toContain(
    "private finding",
  );
  expect(parent).toMatchObject({ key: "root", state: "stopped" });
  expect(child).toMatchObject({
    kind: "subagent",
    parentKey: "root",
    title: "Task aone",
    toolUseId: "call-aone",
  });
  expect(JSON.stringify(child)).not.toContain('"aone"');

  const received = JSON.stringify(await (await read("")).json());
  expect(sender?.key).toBe(worker.key);
  expect(received).toContain(`"deliveredBy":{"memberKey":"${worker.key}"}`);
  expect(received).not.toContain('"private"');

  const shown = await read("", child!.key);
  expect(shown.status).toBe(200);
  const body = (await shown.json()) as PublicSessionShareResponse;
  expect(body.session.id).toBe(child!.key);
  expect(JSON.stringify(body.session.messages)).toContain("docs/found.md");
  for (const guess of ["aone", "agent-aone", "bone", "agent-bone", "private"])
    expect((await read("", guess)).status).toBe(404);

  const file = (path: string, member?: string) =>
    read(`/files/raw?path=${encodeURIComponent(path)}`, member);
  const found = await file("docs/found.md", child!.key);
  if (process.platform === "linux") {
    expect(found.status).toBe(200);
    expect(await found.text()).toBe("what it found\n");
  } else {
    // Public share project reads use Linux descriptor-bound traversal
    // (`openProjectRelativeFile`) and fail closed on other hosts.
    expect(found.status).toBe(404);
  }
  expect((await file("docs/other.md", child!.key)).status).toBe(404);
  // The parent's transcript does not show the file its subagent wrote.
  expect((await file("docs/found.md")).status).toBe(404);

  const owner = (id: string) =>
    app.request(
      `/api/projects/${source.projectId}/sessions/shared/agents/${id}?publicShare=1`,
      { headers: { "X-Yep-Anywhere": "true" } },
    );
  expect((await owner("aone")).status).toBe(200);
  expect((await owner("bone")).status).toBe(404);
});
