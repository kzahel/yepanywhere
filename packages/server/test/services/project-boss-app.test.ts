import { randomUUID } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProjectBossRoster,
  splitProjectBossNote,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppResult } from "../../src/app.js";
import { AuthService } from "../../src/auth/AuthService.js";
import { LimitedUsersService } from "../../src/auth/LimitedUsersService.js";
import { SESSION_COOKIE_NAME } from "../../src/auth/routes.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { createApp } from "../setup/create-app.js";
import { controlledProvider } from "../support/scripted-provider.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

let testDir: string;
let instance: AppResult;
let authService: AuthService;
let metadata: SessionMetadataService;
let projectId: string;
let superuser: string;
let limited: string;
/** Text each provider session was handed, in order. */
let received: Array<{ sessionId: string; text: string }>;
/** Holds a turn open while set. */
let turnGate: Promise<void> | undefined;
/** Holds a session's process back from starting while set. */
let startGate: Promise<void> | undefined;

beforeEach(async () => {
  testDir = join(await realpath(tmpdir()), `project-boss-app-${randomUUID()}`);
  const dataDir = join(testDir, "data");
  const projectPath = join(testDir, "archer", "app");
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectPath, { recursive: true });
  projectId = toUrlProjectId(projectPath);
  received = [];
  turnGate = undefined;
  startGate = undefined;

  authService = new AuthService({ dataDir, cookieSecret: "project-boss" });
  await authService.initialize();
  await authService.enableAuth("superuser-password");
  superuser = `${SESSION_COOKIE_NAME}=${await authService.createSession("superuser")}`;
  limited = `${SESSION_COOKIE_NAME}=${await authService.createSession("archer", "archer")}`;
  const limitedUsersService = new LimitedUsersService({ dataDir });
  await limitedUsersService.initialize();
  await limitedUsersService.create({
    username: "archer",
    password: "correct-horse-battery",
    projectRoot: join(testDir, "archer"),
    newSessionProjects: [projectId],
  });
  const serverSettingsService = new ServerSettingsService({ dataDir });
  await serverSettingsService.initialize();
  await serverSettingsService.updateSettings({ limitedUsersEnabled: true });
  const projectMetadataService = new ProjectMetadataService({ dataDir });
  await projectMetadataService.initialize();
  await projectMetadataService.addProject(projectId as never, projectPath);
  metadata = createTestSessionMetadataService(dataDir);
  await metadata.initialize();

  instance = createApp({
    provider: controlledProvider({
      async startSession(options) {
        await startGate;
        const queue = new MessageQueue();
        const sessionId =
          options.resumeSessionId ?? options.newSessionId ?? randomUUID();
        const stop = new AbortController();
        async function* iterator(): AsyncIterableIterator<SDKMessage> {
          yield { type: "system", subtype: "init", session_id: sessionId };
          for await (const input of queue) {
            if (stop.signal.aborted) return;
            const content = input.message.content;
            received.push({
              sessionId,
              text:
                typeof content === "string" ? content : JSON.stringify(content),
            });
            await turnGate;
            yield { type: "result", session_id: sessionId };
          }
        }
        return {
          iterator: iterator(),
          queue,
          abort: async () => stop.abort(),
        };
      },
    }),
    dataDir,
    projectsDir: join(testDir, "claude"),
    getCatalogFamilies: () => ["claude"],
    authService,
    authDisabled: false,
    limitedUsersService,
    serverSettingsService,
    projectMetadataService,
    sessionMetadataService: metadata,
  });
});

afterEach(async () => {
  await instance.disposeSessionReaders();
  await authService.flushPendingWrites();
  closeTestDiscoveryDatabases();
  await rm(testDir, { recursive: true, force: true });
});

function send(cookie: string, method: string, path: string, body?: unknown) {
  return instance.app.request(`/api${path}`, {
    method,
    headers: {
      Cookie: cookie,
      "X-Yep-Anywhere": "true",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const create = (message: string, extra: object = {}, cookie = superuser) =>
  send(cookie, "POST", `/projects/${projectId}/session-creations`, {
    requestId: randomUUID(),
    message,
    provider: "claude",
    clientTimestamp: Date.now(),
    ...extra,
  });

async function accepted(response: Response): Promise<string> {
  const raw = await response.text();
  expect(response.status, raw).toBe(202);
  return (JSON.parse(raw) as { sessionId: string }).sessionId;
}

async function start(message: string): Promise<string> {
  const sessionId = await accepted(await create(message));
  await vi.waitFor(() =>
    expect(received.some((r) => r.sessionId === sessionId)).toBe(true),
  );
  return sessionId;
}

const turnOff = () =>
  send(superuser, "PUT", "/settings", { projectBoss: { enabled: false } });

it("is on, and inert, before anyone uses it", async () => {
  const session = await start("ordinary work");
  const roster = await (await send(superuser, "GET", "/project-bosses")).json();
  expect(roster).toMatchObject({ enabled: true, bosses: [], members: [] });
  expect(received.find((r) => r.sessionId === session)?.text).toBe(
    "ordinary work",
  );
});

it("gives a session started with /boss its instructions and roster", async () => {
  const worker = await start("fix the parser");
  const added = await send(
    superuser,
    "PUT",
    `/sessions/${worker}/project-boss`,
    { role: "member", projectId },
  );
  expect(added.status).toBe(200);

  const boss = await start("/boss Sort these out");
  const { note, text } = splitProjectBossNote(
    received.find((r) => r.sessionId === boss)!.text,
  );
  expect(text).toBe("Sort these out");
  expect(note).toContain(`session ${worker}`);
  const roster = (await (
    await send(superuser, "GET", "/project-bosses")
  ).json()) as ProjectBossRoster;
  expect(roster).toMatchObject({
    enabled: true,
    bosses: [{ sessionId: boss, projectId }],
    members: [{ sessionId: worker, projectId, sessionProjectId: projectId }],
  });
});

it("starts a running session as boss from its menu, and ends it", async () => {
  const boss = await start("hello");
  const path = `/sessions/${boss}/project-boss`;
  expect((await send(superuser, "PUT", path, { role: "boss" })).status).toBe(
    200,
  );
  await vi.waitFor(() => expect(received).toHaveLength(2));
  expect(received[1]!.text).toContain("You are the boss session");
  const ended = await send(superuser, "DELETE", path);
  expect(await ended.json()).toMatchObject({ bosses: [], members: [] });
  expect((await send(superuser, "PUT", path, { role: "chief" })).status).toBe(
    400,
  );
});

it("starts a session under a boss in one request", async () => {
  const boss = await start("hello");
  await send(superuser, "PUT", `/sessions/${boss}/project-boss`, {
    role: "boss",
  });
  let open = () => {};
  startGate = new Promise((resolve) => {
    open = resolve;
  });
  const members = async () =>
    (
      (await (
        await send(superuser, "GET", "/project-bosses")
      ).json()) as ProjectBossRoster
    ).members.map(({ sessionId }) => sessionId);
  const request = { requestId: randomUUID(), bossProjectId: projectId };
  const body = { ...request, clientTimestamp: 1 };
  const worker = await accepted(await create("Check the notes", body));
  // On the roster before its process has started.
  expect(await members()).toEqual([worker]);
  expect(await accepted(await create("Check the notes", body))).toBe(worker);
  open();
  await vi.waitFor(() =>
    expect(received.some((r) => r.sessionId === worker)).toBe(true),
  );
  expect(await members()).toEqual([worker]);

  const under = { bossProjectId: projectId };
  expect((await create("Never started", under, limited)).status).toBe(403);
  for (const bossProjectId of ["?", null, 1])
    expect((await create("Never started", { bossProjectId })).status).toBe(400);

  // Turned off once the request has been let through: the choice stands.
  const lookUp = ProjectScanner.prototype.getOrCreateProject;
  vi.spyOn(
    ProjectScanner.prototype,
    "getOrCreateProject",
  ).mockImplementationOnce(async function (this: ProjectScanner, ...args) {
    await turnOff();
    return lookUp.apply(this, args);
  });
  const late = await accepted(await create("Started just in time", under));
  expect(metadata.getMetadata(late)?.projectBoss).toMatchObject({ projectId });
  const refused = await create("Never started", under);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    reason: "creation-not-accepted",
  });
  expect(received.some((r) => r.text.includes("Never started"))).toBe(false);
});

it("is refused to limited users, and while turned off", async () => {
  const session = await start("hello");
  const path = `/sessions/${session}/project-boss`;
  expect((await send(limited, "GET", "/project-bosses")).status).toBe(403);
  expect((await send(limited, "PUT", path, { role: "boss" })).status).toBe(403);
  expect((await send(limited, "DELETE", path)).status).toBe(403);
  await turnOff();
  expect((await send(superuser, "PUT", path, { role: "boss" })).status).toBe(
    403,
  );
});

it.each(["the session stops being boss", "the feature is turned off"])(
  "takes a queued start back when %s",
  async (cause) => {
    let release!: () => void;
    turnGate = new Promise<void>((done) => {
      release = done;
    });
    const session = await start("working");
    const path = `/sessions/${session}/project-boss`;
    expect((await send(superuser, "PUT", path, { role: "boss" })).status).toBe(
      200,
    );
    const ended = cause.includes("feature")
      ? await turnOff()
      : await send(superuser, "DELETE", path);
    expect(ended.status).toBe(200);
    const process = instance.supervisor.getProcessForSession(session)!;
    expect(process.queueDepth).toBe(0);
    expect(process.getDeferredQueueSummary()).toEqual([]);
    release();
  },
);
