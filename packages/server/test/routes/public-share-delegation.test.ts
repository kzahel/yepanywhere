import {
  type AppSession,
  isPublicShareDelegation,
  type ProjectBossRoster,
  PUBLIC_SHARE_MANAGEMENT_FREEZE_CONFIRMATION,
  type PublicSessionSharePublicMetadata,
  type PublicSessionShareResponse,
  toUrlProjectId,
  type UrlProjectId,
  wrapProjectBossNote,
} from "@yep-anywhere/shared";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PublicShareRoutesDeps } from "../../src/routes/public-share-access.js";
import { createPublicShareManagementFreezeRoutes } from "../../src/routes/public-share-management-freeze.js";
import {
  createPublicSharePublicRoutes,
  createPublicShareRoutes,
} from "../../src/routes/public-shares.js";
import { PublicShareService } from "../../src/services/PublicShareService.js";
import type { VerifiedSubagent } from "../../src/sessions/verified-subagents.js";
import type { Message } from "../../src/supervisor/types.js";

const AT = "2026-12-01T00:00:00.000Z";
const BOSS = "boss-session";
const VIEWER = "viewer-1";

let dir: string;
let projects: Record<"boss" | "one" | "two", UrlProjectId>;
let sessions: Map<string, AppSession>;
let subagents: VerifiedSubagent[];
let subagentRows: Map<string, Message[]>;
let roster: ProjectBossRoster;
let subagentsKnown: boolean;
let turnSenders: Record<string, Array<[string, string]>>;
let service: PublicShareService;
let deps: PublicShareRoutesDeps;

function row(uuid: string, text: string): Message {
  return {
    type: "assistant",
    uuid,
    parentUuid: null,
    timestamp: AT,
    message: { role: "assistant", content: [{ type: "text", text }] },
  } as unknown as Message;
}

function session(id: string, projectId: UrlProjectId, text: string) {
  const messages = [row(`${id}-m1`, text)];
  sessions.set(id, {
    id,
    projectId,
    title: `Title of ${id}`,
    fullTitle: `Title of ${id}`,
    createdAt: AT,
    updatedAt: AT,
    messageCount: messages.length,
    ownership: { owner: "none" },
    provider: "claude",
    messages,
  } as unknown as AppSession);
}

function subagent(
  id: string,
  text: string,
  fields: Partial<VerifiedSubagent> = {},
) {
  subagents.push({
    id,
    parentSessionId: BOSS,
    toolUseId: `call-${id}`,
    title: `Task ${id}`,
    status: "completed",
    updatedAt: AT,
    launchedBy: null,
    ...fields,
  } as VerifiedSubagent);
  subagentRows.set(id, [{ ...row(`${id}-m1`, text), isSubagent: true }]);
}

async function openService() {
  service = new PublicShareService({ dataDir: path.join(dir, "data") });
  await service.initialize();
  deps = {
    publicShareService: service,
    dataDir: path.join(dir, "data"),
    getPublicSharesEnabled: () => true,
    getRemoteAccessEnabled: () => true,
    getRelayStatus: () => "waiting",
    getRelayConfig: () => ({
      url: "wss://relay.example/ws",
      username: "host-one",
    }),
    loadSession: async (_project, id) =>
      structuredClone(sessions.get(id) ?? null),
    loadCompleteSession: async (_project, id) =>
      structuredClone(sessions.get(id) ?? null),
    loadSubagents: async (_project, id) => ({
      known: subagentsKnown,
      truncated: false,
      subagents: id === BOSS && subagentsKnown ? [...subagents] : [],
    }),
    loadSubagentMessages: async (_project, _parent, id) =>
      structuredClone(subagentRows.get(id) ?? null),
    loadBossRoster: async () => roster,
    getTurnSenders: (id) => new Map(turnSenders[id]),
    getSessionState: (id) => (id === "worker-1" ? "working" : "idle"),
    fetchProjectFile: async (projectId, file, { projectRoot } = {}) =>
      new Response(
        await fs.readFile(
          path.join(
            projectRoot ?? Buffer.from(projectId, "base64url").toString(),
            file,
          ),
        ),
      ),
  } as PublicShareRoutesDeps;
}

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function create(options: Record<string, unknown> = {}) {
  const response = await createPublicShareRoutes(deps).request(
    "/",
    post({
      projectId: projects.boss,
      sessionId: BOSS,
      mode: "live",
      ...options,
    }),
  );
  const body = (await response.json()) as {
    url?: string;
    shareId?: string;
    error?: string;
  };
  const secret = /\/share\/([A-Za-z0-9_-]+)/.exec(body.url ?? "")?.[1] ?? "";
  return { status: response.status, body, secret };
}

const get = (secret: string, suffix = "", query: Record<string, string> = {}) =>
  createPublicSharePublicRoutes(deps).request(
    `/${secret}${suffix}?${new URLSearchParams(query)}`,
  );

async function metadata(secret: string, query: Record<string, string> = {}) {
  const response = await get(secret, "/metadata", query);
  expect(response.status).toBe(200);
  return (await response.json()) as PublicSessionSharePublicMetadata;
}

async function members(secret: string, query: Record<string, string> = {}) {
  const { delegation } = await metadata(secret, query);
  expect(isPublicShareDelegation(delegation)).toBe(true);
  return new Map(delegation!.members.map((member) => [member.title, member]));
}

async function transcript(secret: string, query: Record<string, string> = {}) {
  const response = await get(secret, "", query);
  return {
    status: response.status,
    body: response.ok
      ? ((await response.json()) as PublicSessionShareResponse)
      : null,
  };
}

async function text(secret: string, query: Record<string, string> = {}) {
  return JSON.stringify((await transcript(secret, query)).body?.session);
}

/** How many sessions' content the store holds. */
async function heldStates() {
  return (await fs.readdir(path.join(dir, "data", "public-shares", "shares")))
    .length;
}

beforeEach(async () => {
  dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "public-share-delegation-")),
  );
  const root = async (name: string, content: string) => {
    const folder = path.join(dir, name);
    await fs.mkdir(path.join(folder, "docs"), { recursive: true });
    await fs.writeFile(path.join(folder, "docs", "notes.md"), content);
    return toUrlProjectId(folder);
  };
  projects = {
    boss: await root("boss", "boss notes"),
    one: await root("one", "notes of one"),
    two: await root("two", "notes of two"),
  };
  sessions = new Map();
  subagents = [];
  subagentRows = new Map();
  subagentsKnown = true;
  turnSenders = {};
  session(BOSS, projects.boss, "boss says");
  session("worker-1", projects.one, "first works `docs/notes.md`");
  session("worker-2", projects.two, "second works `docs/notes.md`");
  session("worker-3", projects.two, "third works");
  session("stranger", projects.one, "stranger's secret");
  const member = (sessionId: string, sessionProjectId: UrlProjectId) => ({
    projectId: projects.boss,
    sessionId,
    sessionProjectId,
    title: `Title of ${sessionId}`,
  });
  roster = {
    enabled: true,
    bosses: [{ projectId: projects.boss, sessionId: BOSS }],
    members: [
      member("worker-1", projects.one),
      member("worker-2", projects.two),
      member("worker-3", projects.two),
      { ...member("stranger", projects.one), projectId: projects.one },
    ],
    asOf: 1,
  };
  await openService();
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const WORKERS = { workerSessionIds: ["worker-1", "worker-2"] };

describe("sharing one session", () => {
  it("says nothing of delegated work and opens no other transcript", async () => {
    subagent("alpha", "alpha found it");
    const { secret } = await create();

    expect((await metadata(secret)).delegation).toBeUndefined();
    const shown = await transcript(secret);
    expect(shown.body?.share.delegation).toBeUndefined();
    expect((await transcript(secret, { member: "root" })).status).toBe(200);

    const { secret: wider } = await create({
      includeSubagents: true,
      ...WORKERS,
    });
    for (const { key, kind } of (await members(wider)).values())
      expect((await transcript(secret, { member: key })).status).toBe(
        kind === "root" ? 200 : 404,
      );
  });
});

describe("choosing what to share", () => {
  it("tells the owner's client that delegated work can be shared", async () => {
    const status = async (from: PublicShareRoutesDeps) =>
      (
        await (
          await createPublicShareRoutes(from).request(
            `/sessions/${projects.boss}/${BOSS}`,
          )
        ).json()
      ).supportsDelegation;
    expect(await status(deps)).toBe(true);
    expect(await status({ ...deps, loadSubagents: undefined })).toBeUndefined();
  });

  it.each([
    ["a session outside the boss's roster", { workerSessionIds: ["nobody"] }],
    ["another boss's worker", { workerSessionIds: ["stranger"] }],
    [
      "a mix of known and unknown",
      { workerSessionIds: ["worker-1", "nobody"] },
    ],
    ["the boss itself", { workerSessionIds: [BOSS] }],
    ["workers of a session that is no boss", { ...WORKERS, sessionId: "one" }],
    ["more workers than allowed", { workerSessionIds: tooMany() }],
    ["a flag that is not a boolean", { includeSubagents: "yes" }],
    ["ids that are not strings", { workerSessionIds: [1] }],
  ])("refuses %s", async (_name, options) => {
    const { status } = await create(options);
    expect(status).toBe(400);
    expect(service.getValidShareCount()).toBe(0);
  });

  it("keeps the chosen workers when the roster changes later", async () => {
    const { secret } = await create(WORKERS);
    roster = {
      ...roster,
      members: roster.members.filter(
        ({ sessionId }) => sessionId === "worker-3",
      ),
    };
    expect([...(await members(secret)).keys()]).toEqual([
      `Title of ${BOSS}`,
      "Title of worker-1",
      "Title of worker-2",
    ]);
  });
});

function tooMany() {
  return Array.from({ length: 33 }, (_, index) => `worker-${index}`);
}

describe("a live link to delegated work", () => {
  it("opens each worker in its own project", async () => {
    const { secret } = await create(WORKERS);
    const list = await members(secret);
    const one = list.get("Title of worker-1")!;
    const two = list.get("Title of worker-2")!;
    expect(one).toMatchObject({
      kind: "worker",
      parentKey: "root",
      projectName: "one",
      state: "working",
    });
    expect(two).toMatchObject({ projectName: "two", state: "idle" });
    expect(JSON.stringify([...list.values()])).not.toContain("worker-1-");

    const shown = await transcript(secret, { member: one.key });
    expect(shown.body?.share).toMatchObject({
      title: "Title of worker-1",
      delegation: { currentKey: one.key },
    });
    expect(JSON.stringify(shown.body?.session)).toContain("first works");
    expect(await text(secret)).toContain("boss says");

    const file = async (member?: string) => {
      const response = await get(secret, "/files/raw", {
        path: "docs/notes.md",
        ...(member ? { member } : {}),
      });
      return response.ok ? await response.text() : response.status;
    };
    expect(await file(one.key)).toBe("notes of one");
    expect(await file(two.key)).toBe("notes of two");
    // The boss's transcript shows no such file, though its project has one.
    expect(await file()).toBe(404);
    expect(await file("w-unknown")).toBe(404);
  });

  it("follows subagents as the provider's records change", async () => {
    subagent("alpha", "alpha found it");
    const { secret } = await create({ includeSubagents: true });
    expect((await members(secret)).size).toBe(2);

    subagent("beta", "beta runs", {
      parentSessionId: "alpha",
      launchedBy: "alpha",
      status: "running",
    });
    subagent("gamma", "gamma ran", { launchedBy: undefined });
    const list = await members(secret);
    const alpha = list.get("Task alpha")!;
    const beta = list.get("Task beta")!;
    expect(alpha).toMatchObject({
      kind: "subagent",
      parentKey: "root",
      state: "stopped",
      toolUseId: "call-alpha",
    });
    expect(beta).toMatchObject({ parentKey: alpha.key, state: "working" });
    expect(list.get("Task gamma")).not.toHaveProperty("parentKey");

    const shown = await transcript(secret, { member: beta.key });
    expect(shown.body?.session.id).toBe(beta.key);
    expect(JSON.stringify(shown.body)).toContain("beta runs");
    expect(shown.body?.session.messages[0]).not.toHaveProperty("isSubagent");

    subagents = subagents.filter(({ id }) => id !== "beta");
    expect((await transcript(secret, { member: beta.key })).status).toBe(404);
  });

  it("keeps an unread list retryable until the provider can answer", async () => {
    subagent("alpha", "alpha found it");
    const { secret } = await create({ includeSubagents: true });
    const member = (await members(secret)).get("Task alpha")!.key;
    subagentsKnown = false;
    for (const route of ["", "/metadata", "/session-chunks", "/files/raw"]) {
      const result = await get(secret, route, { member });
      expect(result.status, route).toBe(503);
      expect(await result.json()).toMatchObject({ retryable: true });
    }
    subagentsKnown = true;
    expect(await text(secret, { member })).toContain("alpha found it");
  });

  it("keeps children of selected workers within their own project and grant", async () => {
    subagent("alpha", "worker evidence", { parentSessionId: "worker-1" });
    subagent("beta", "nested evidence", {
      parentSessionId: "alpha",
      launchedBy: "alpha",
    });
    deps.loadSubagents = async (_, id) => ({
      known: true,
      truncated: false,
      subagents: id === "worker-1" ? subagents : [],
    });
    deps.loadSubagentMessages = async (project, parent, id) =>
      project === projects.one && parent === "worker-1"
        ? structuredClone(subagentRows.get(id) ?? null)
        : null;
    const all = await create({ ...WORKERS, includeSubagents: true });
    const other = await create({
      workerSessionIds: ["worker-2"],
      includeSubagents: true,
    });
    const list = await members(all.secret);
    const alpha = list.get("Task alpha")!;
    const beta = list.get("Task beta")!;
    expect(alpha.parentKey).toBe(list.get("Title of worker-1")!.key);
    expect(beta.parentKey).toBe(alpha.key);
    const query = { member: beta.key };
    expect(await text(all.secret, query)).toContain("nested evidence");
    const response = await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}/freeze-live`,
      { method: "POST" },
    );
    expect(response.status).toBe(200);
    await openService();
    expect(await text(all.secret, query)).toContain("nested evidence");
    expect((await transcript(other.secret, query)).status).toBe(404);
  });

  it("sends a subagent's new rows, or all of them after a lost place", async () => {
    subagent("alpha", "row one");
    subagentRows.get("alpha")!.push(row("alpha-m2", "row two"));
    const { secret } = await create({ includeSubagents: true });
    const { key } = (await members(secret)).get("Task alpha")!;

    const next = await transcript(secret, {
      member: key,
      afterMessageId: "alpha-m1",
    });
    expect(next.body?.session.messages).toHaveLength(1);
    expect(next.body?.share.history).toEqual({ total: 2 });
    const lost = await transcript(secret, {
      member: key,
      afterMessageId: "gone",
    });
    expect(lost.body?.session.messages).toHaveLength(2);
    expect(lost.body?.share.history).toEqual({ total: 2, replace: true });
  });

  it.each(["live", "frozen"])(
    "opens a file on a %s link only through a transcript that shows it",
    async (mode) => {
      await fs.writeFile(path.join(dir, "one", "docs", "only.md"), "only one");
      // The same name exists in the other project, which never shows it.
      await fs.writeFile(path.join(dir, "two", "docs", "only.md"), "unshown");
      session("worker-1", projects.one, "wrote `docs/only.md`");
      const { secret, status } = await create({ mode, ...WORKERS });
      expect(status).toBe(200);
      const list = await members(secret);
      const read = async (member?: string) => {
        const response = await get(secret, "/files/raw", {
          path: "docs/only.md",
          ...(member ? { member } : {}),
        });
        return response.ok ? await response.text() : response.status;
      };
      expect(await read(list.get("Title of worker-1")!.key)).toBe("only one");
      expect(await read(list.get("Title of worker-2")!.key)).toBe(404);
      expect(await read()).toBe(404);
      expect(await read("w-unknown")).toBe(404);
    },
  );

  // Live file shares walk the project through Linux descriptor-bound reads
  // (`openProjectRelativeFile`) and fail closed on other hosts.
  it.skipIf(process.platform !== "linux")(
    "refuses a member key on a link to one file",
    async () => {
      const { secret } = await service.createFileShare({
        projectId: projects.one,
        path: "docs/notes.md",
        title: "notes.md",
        buildPublicUrl: (value) => `https://viewer.example/share/${value}`,
      });
      const read = async (query: Record<string, string>) =>
        (await get(secret, "/files/raw", { path: "docs/notes.md", ...query }))
          .status;
      expect(await read({})).toBe(200);
      expect(await read({ member: "w-unknown" })).toBe(404);
    },
  );

  it("rejects a key it did not list on every route", async () => {
    subagent("alpha", "alpha found it");
    const { secret } = await create({ includeSubagents: true, ...WORKERS });
    for (const member of ["", "alpha", "worker-1", "w-unknown", "__proto__"])
      for (const suffix of [
        "",
        "/metadata",
        "/session-chunks",
        "/files",
        "/files/raw",
      ])
        expect({
          member,
          suffix,
          status: (
            await get(secret, suffix, {
              member,
              path: "docs/notes.md",
              viewerId: VIEWER,
            })
          ).status,
        }).toEqual({ member, suffix, status: 404 });
  });

  it("transfers each member's chunks under its own cursor", async () => {
    const { secret } = await create(WORKERS);
    const { key } = (await members(secret)).get("Title of worker-1")!;
    const read = async (query: Record<string, string>) => {
      const { sessionChunks } = await metadata(secret, {
        viewerId: VIEWER,
        ...query,
      });
      expect(sessionChunks).toBeDefined();
      const response = await get(secret, "/session-chunks", {
        viewerId: VIEWER,
        ...query,
      });
      expect(response.status).toBe(200);
      return JSON.parse(
        gunzipSync(Buffer.from(await response.arrayBuffer())).toString(),
      ) as AppSession & { delegation?: { currentKey: string } };
    };
    const worker = await read({ member: key });
    expect(JSON.stringify(worker)).toContain("first works");
    expect(worker.delegation?.currentKey).toBe(key);
    expect(JSON.stringify(await read({}))).toContain("boss says");
  });

  it("disconnects a viewer from every member", async () => {
    const { secret } = await create(WORKERS);
    const { key } = (await members(secret)).get("Title of worker-1")!;
    const query = { member: key, viewerId: VIEWER };
    expect((await transcript(secret, query)).status).toBe(200);
    await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}/viewers/${VIEWER}`,
      { method: "DELETE" },
    );
    expect((await transcript(secret, query)).status).toBe(404);
    expect(
      (await get(secret, "/files/raw", { ...query, path: "docs/notes.md" }))
        .status,
    ).toBe(404);
  });
});

describe("freezing delegated work", () => {
  const everything = { includeSubagents: true, ...WORKERS };

  /** What changes after a freeze, none of which a frozen link may show. */
  async function moveOn() {
    session("worker-1", projects.one, "first moved on");
    session(BOSS, projects.boss, "boss moved on");
    subagentRows.set("alpha", [row("alpha-m1", "alpha moved on")]);
    subagent("late", "late arrival");
    roster = { ...roster, members: [] };
    await fs.writeFile(path.join(dir, "one", "docs", "notes.md"), "edited");
  }

  async function expectPinned(
    secret: string,
    query: Record<string, string> = {},
  ) {
    const list = await members(secret, query);
    expect([...list.keys()]).toEqual([
      `Title of ${BOSS}`,
      "Title of worker-1",
      "Title of worker-2",
      "Task alpha",
    ]);
    for (const member of list.values()) {
      expect(member.capturedAt).toBeDefined();
      expect(member.state).toBeUndefined();
    }
    const read = (title: string) =>
      text(secret, { ...query, member: list.get(title)!.key });
    expect(await text(secret, query)).toContain("boss says");
    expect(await read("Title of worker-1")).toContain("first works");
    expect(await read("Task alpha")).toContain("alpha found it");
    const { linkedFileMode, key } = list.get("Title of worker-1")!;
    const file = await get(secret, "/files/raw", {
      ...query,
      path: "docs/notes.md",
      member: key,
    });
    expect(await file.text()).toBe(
      linkedFileMode === "cow" ? "notes of one" : "edited",
    );
    const chunks = await get(secret, "/session-chunks", {
      ...query,
      member: key,
    });
    expect(chunks.status).toBe(200);
    expect(
      gunzipSync(Buffer.from(await chunks.arrayBuffer())).toString(),
    ).toContain("first works");
  }

  beforeEach(() => subagent("alpha", "alpha found it"));

  it("pins every member of a link created frozen, across a restart", async () => {
    const { secret, status } = await create({ mode: "frozen", ...everything });
    expect(status).toBe(200);
    await moveOn();
    await expectPinned(secret);
    await openService();
    await expectPinned(secret);
  });

  it("pins a session's live links, each with what it selected", async () => {
    const all = await create(everything);
    const plain = await create();
    const some = await create({ workerSessionIds: ["worker-2"] });
    const response = await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}/freeze-live`,
      { method: "POST" },
    );
    expect(response.status).toBe(200);
    await moveOn();
    await expectPinned(all.secret);
    expect((await metadata(plain.secret)).delegation).toBeUndefined();
    expect([...(await members(some.secret)).keys()]).toEqual([
      `Title of ${BOSS}`,
      "Title of worker-2",
    ]);
  });

  it("pins links frozen from the management list", async () => {
    const { secret, body } = await create(everything);
    const response = await createPublicShareManagementFreezeRoutes(
      deps,
    ).request(
      "/public-shares/freeze-live",
      post({
        confirmation: PUBLIC_SHARE_MANAGEMENT_FREEZE_CONFIRMATION,
        shareIds: [body.shareId],
      }),
    );
    expect(response.status).toBe(200);
    await moveOn();
    await expectPinned(secret);
  });

  it("pins one viewer's copy and leaves the link live for others", async () => {
    const { secret } = await create(everything);
    expect((await transcript(secret, { viewerId: VIEWER })).status).toBe(200);
    const response = await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}/viewers/${VIEWER}/freeze`,
      { method: "POST" },
    );
    expect(response.status).toBe(200);
    await moveOn();
    await expectPinned(secret, { viewerId: VIEWER });
    const live = await members(secret, { viewerId: "viewer-2" });
    expect(live.has("Task late")).toBe(true);
    expect(
      await text(secret, {
        viewerId: "viewer-2",
        member: live.get("Title of worker-1")!.key,
      }),
    ).toContain("first moved on");
  });

  it("changes nothing when one member cannot be captured", async () => {
    const { secret } = await create(everything);
    const before = await heldStates();
    sessions.delete("worker-2");
    const freeze = () =>
      createPublicShareRoutes(deps).request(
        `/sessions/${projects.boss}/${BOSS}/freeze-live`,
        { method: "POST" },
      );
    const failed = await freeze();
    expect(failed.status).toBe(409);
    expect((await failed.json()).error).toContain("Title of worker-2");
    expect((await metadata(secret)).mode).toBe("live");
    expect(await heldStates()).toBe(before);

    session("worker-2", projects.two, "second works");
    subagentsKnown = false;
    expect(await (await freeze()).json()).toMatchObject({ retryable: true });
    expect((await metadata(secret)).mode).toBe("live");
  });

  it("removes every member's copy with the link", async () => {
    const { secret } = await create({ mode: "frozen", ...everything });
    expect(await heldStates()).toBeGreaterThan(1);
    await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}`,
      { method: "DELETE" },
    );
    expect((await transcript(secret)).status).toBe(404);
    expect(await heldStates()).toBe(0);
  });
});

describe("who sent a delivered turn", () => {
  const turn = (uuid: string) =>
    ({
      type: "user",
      uuid,
      timestamp: AT,
      message: { role: "user", content: `sent as ${uuid}` },
    }) as unknown as AppSession["messages"][number];

  /** Each row's sender, as the title of the transcript it links to. */
  async function senders(secret: string, title: string) {
    const list = await members(secret);
    const titles = new Map([...list].map(([name, { key }]) => [key, name]));
    const { body } = await transcript(secret, { member: list.get(title)!.key });
    expect(JSON.stringify(body?.session)).not.toMatch(/worker-3|stranger/);
    return body!.session.messages.flatMap(({ deliveredBy }) =>
      deliveredBy ? [titles.get(deliveredBy.memberKey)] : [],
    );
  }

  beforeEach(() => {
    sessions
      .get(BOSS)!
      .messages.push(turn("from-1"), turn("from-3"), turn("typed"));
    sessions.get("worker-1")!.messages.unshift(turn("task"));
    sessions.get(BOSS)!.messageCount = 4;
    sessions.get("worker-1")!.messageCount = 2;
    turnSenders = {
      [BOSS]: [
        ["from-1", "worker-1"],
        ["from-3", "worker-3"],
      ],
      "worker-1": [["task", BOSS]],
    };
  });

  it.each(["live", "frozen"])(
    "links a %s handoff and its answer, and no session left out",
    async (mode) => {
      const { secret, status } = await create({ mode, ...WORKERS });
      expect(status).toBe(200);
      expect(await senders(secret, `Title of ${BOSS}`)).toEqual([
        "Title of worker-1",
      ]);
      expect(await senders(secret, "Title of worker-1")).toEqual([
        `Title of ${BOSS}`,
      ]);
    },
  );

  it("keeps the links when live links are frozen", async () => {
    const { secret } = await create(WORKERS);
    const response = await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}/freeze-live`,
      { method: "POST" },
    );
    expect(response.status).toBe(200);
    expect(await senders(secret, `Title of ${BOSS}`)).toEqual([
      "Title of worker-1",
    ]);
  });

  it("says nothing on a link to one session", async () => {
    const { secret } = await create();
    expect(await text(secret)).not.toContain("deliveredBy");
  });

  it("keeps excluded sender keys out of shared frozen bytes", async () => {
    const plain = await create();
    await create(WORKERS);
    const result = await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}/freeze-live`,
      { method: "POST" },
    );
    expect(result.status).toBe(200);
    expect(await text(plain.secret)).not.toContain("deliveredBy");
  });

  it("retries if a narrower link appears during capture", async () => {
    const original = await create(WORKERS);
    const load = deps.loadCompleteSession!;
    let added = false;
    deps.loadCompleteSession = async (...args) => {
      if (!added) {
        added = true;
        expect((await create()).status).toBe(200);
      }
      return load(...args);
    };
    const result = await createPublicShareRoutes(deps).request(
      `/sessions/${projects.boss}/${BOSS}/freeze-live`,
      { method: "POST" },
    );
    expect(result.status).toBe(409);
    expect((await metadata(original.secret)).mode).toBe("live");
  });
});

describe("titles kept with a link", () => {
  it("drops a boss's note and still opens after a restart", async () => {
    const noted = wrapProjectBossNote("ask session-77", "Fix the parser");
    sessions.get(BOSS)!.title = noted;
    sessions.get(BOSS)!.initialPrompt = noted;
    roster.members[0]!.title = `${noted} ${"long ".repeat(300)}`;
    const { secret } = await create(WORKERS);
    await openService();
    const shown = await metadata(secret);
    expect(JSON.stringify(shown)).not.toContain("session-77");
    expect(shown).toMatchObject({
      title: "Fix the parser",
      initialPrompt: "Fix the parser",
    });
    expect(shown.delegation?.members[1]?.title).toMatch(/^Fix the parser long/);
  });

  it("cleans a title stored before notes were removed", async () => {
    const { secret } = await create({ title: "Placeholder" });
    const file = path.join(dir, "data", "public-shares", "grants.json");
    const stored = await fs.readFile(file, "utf8");
    await fs.writeFile(
      file,
      stored.replace(
        '"Placeholder"',
        JSON.stringify("<ya-boss> ask session-77 </ya-boss> Fix it"),
      ),
    );
    await openService();
    expect((await metadata(secret)).title).toBe("Fix it");
  });
});
