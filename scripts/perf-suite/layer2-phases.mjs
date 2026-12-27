/**
 * The steps of the nightly headless run. Each does a fixed amount of client
 * work against a running server and returns what it cost and delivered;
 * `layer2-evaluation.mjs` decides what that means.
 */
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  createDetailClient,
  followCollections,
  markerCounts,
  reconnectingRequest,
} from "./layer2-clients.mjs";
import { isPopulationId } from "./layer2-fixture.mjs";
import {
  measureWork,
  mergeWork,
  settleWork,
  workTotal,
} from "./layer2-work-counts.mjs";
import { round } from "./core.mjs";
import { requestJson, wait } from "./process-fixture.mjs";
import { TIER1_PROVIDERS } from "./layer2-native-stores.mjs";

/** Quiet long enough that a debounced catalog refresh has also run. */
const CHANGE_QUIET_MS = 1_500;
const READ_QUIET_MS = 200;
/** Providers whose own watcher publishes a change made outside YA. */
export const PUBLISHED_PROVIDERS = [...TIER1_PROVIDERS, "copilot"];
/** Providers whose detail needs no provider database. */
export const FILE_ONLY_PROVIDERS = ["claude", "pi", "copilot"];

export const pageRequests = (limit) => ({
  sidebar: `/api/sessions/sidebar?recentLimit=${limit}`,
  inbox: "/api/inbox?summaryMode=retained",
  sessions: `/api/sessions?summaryMode=retained&limit=${limit}`,
});

/** Sidebar and list pages lead with rows; Inbox groups them by tier. */
const pageRows = (body) =>
  Object.values(body)
    .filter(Array.isArray)
    .flat()
    .map((row) => row.id ?? row.sessionId)
    .filter(Boolean);

export function createPhaseContext({ fixture, profile, server }) {
  const { requestMs } = profile.ceilings;
  const get = (target) =>
    requestJson(`${server.baseUrl}${target}`, { timeoutMs: requestMs });
  const measure = (operation, quietMs = READ_QUIET_MS) =>
    measureWork(server, wait, operation, quietMs, requestMs);
  return { fixture, profile, server, get, measure };
}

const selectedWith = (fixture, role) =>
  [...fixture.selected.values()].filter(({ key }) =>
    key.startsWith(`${role}-`),
  );

/**
 * Wait until every seeded session is listed; the cost of the first index. An
 * answer that arrives past the ceiling fails, even if the list is complete.
 */
export async function measureCatalogBuild(context, expected) {
  const { get, profile, server } = context;
  const { catalogBuildMs } = profile.ceilings;
  let total = 0;
  let completeMs = 0;
  while (true) {
    const { body } = await get(
      "/api/sessions?summaryMode=retained&limit=1&includeStats=true",
    );
    completeMs = performance.now() - server.spawnedAt;
    total = body.stats?.totalCount ?? 0;
    if (completeMs > catalogBuildMs)
      throw new Error(
        `Listed ${total} of ${expected} sessions after ${round(completeMs, 0)} ms; the ceiling is ${catalogBuildMs} ms`,
      );
    if (body.catalog?.complete && !body.catalog.refreshing && total >= expected)
      break;
    await wait(100);
  }
  const during = await server.takeWork();
  const after = await settleWork(
    server,
    wait,
    CHANGE_QUIET_MS,
    profile.ceilings.requestMs,
  );
  return {
    listed: total,
    listeningMs: round(server.listeningMs, 0),
    completeMs: round(completeMs, 0),
    work: mergeWork([during, after]),
  };
}

/** Open every selected session once: first opens may index a whole file. */
export async function primeSelected({ fixture, get }) {
  for (const session of fixture.selected.values())
    await get(createDetailClient(session).openPath);
}

export async function measurePages({ get, measure, profile }) {
  const pages = {};
  for (const [name, target] of Object.entries(
    pageRequests(profile.pageLimit),
  )) {
    await get(target);
    const { result, work } = await measure(() => get(target));
    const rows = pageRows(result.body);
    pages[name] = {
      rows: rows.length,
      // The unrelated tail of a page may differ between populations.
      selected: rows.filter((id) => !isPopulationId(id)).length,
      bytes: result.bytes,
      ms: round(result.ms, 1),
      work,
    };
  }
  return pages;
}

async function measureOpens(context, roles) {
  const opens = {};
  for (const role of roles)
    for (const session of selectedWith(context.fixture, role)) {
      const client = createDetailClient(session);
      const { result, work } = await context.measure(() =>
        context.get(client.openPath),
      );
      opens[session.key] = {
        provider: session.provider,
        historyBytes: session.bytes,
        markers: markerCounts(result.body.messages, [session.marker])[0],
        messages: result.body.messages.length,
        bytes: result.bytes,
        ms: round(result.ms, 1),
        work,
      };
    }
  return opens;
}

/** Warm opens of each provider's fixed session and of each long history. */
export const measureDetails = (context) =>
  measureOpens(context, ["detail", "history"]);

/** The same long histories, opened by a process that has not seen them. */
export const measureColdHistory = (context) =>
  measureOpens(context, ["history"]);

/** One outside append per provider, followed over the collection stream. */
export async function measureChanges(context, label) {
  const { fixture, get, measure, profile, server } = context;
  const query = `/sessions?limit=${profile.pageLimit}`;
  const stream = await followCollections(
    server.baseUrl,
    [query, "/inbox"],
    profile.ceilings.requestMs,
  );
  const changes = {};
  const violations = [];
  try {
    for (const session of selectedWith(fixture, "append")) {
      const client = createDetailClient(session);
      violations.push(...client.open((await get(client.openPath)).body));
      const marker = `${session.key}-${label}`;
      const published = PUBLISHED_PROVIDERS.includes(session.provider);
      const { result, work } = await measure(async () => {
        const since = performance.now();
        await session.appendReply(marker);
        if (!published) return null;
        const at = await stream.waitForChange(
          session.id,
          since,
          profile.ceilings.requestMs,
        );
        return round(at - since, 1);
      }, CHANGE_QUIET_MS);
      const caughtUp = await get(client.catchUpPath());
      violations.push(...client.catchUp(caughtUp.body, [marker]));
      const again = await get(client.catchUpPath());
      if (again.body.messages.length)
        violations.push(`${session.key} repeated messages after its cursor`);
      changes[session.provider] = { published, listedMs: result, work };
    }
    violations.push(...stream.violations());
    violations.push(...(await compareWithCanonical(context, stream, query)));
  } finally {
    stream.close();
  }
  return { changes, violations };
}

/**
 * The rows a stream holds, against what a fresh read answers, once updates
 * already on their way have had time to arrive.
 */
async function compareWithCanonical({ get, profile }, stream, query) {
  const deadline = performance.now() + profile.ceilings.drainMs;
  while (true) {
    const { body } = await get(`/api${query}&summaryMode=retained`);
    const rows = stream.followers.get(query).rows();
    const missed = body.sessions
      .filter((row) => rows.get(row.id) !== JSON.stringify(row))
      .map((row) => `${query}: ${row.id} is not the current row`);
    if (rows.size !== body.sessions.length)
      missed.push(`${query}: ${rows.size} rows, not ${body.sessions.length}`);
    if (!missed.length || performance.now() > deadline) return missed;
    await wait(50);
  }
}

/** Whose saved cursors a herd resumes, and which distinct pages it asks for. */
export async function saveCursors(context) {
  const cursors = [];
  for (const session of selectedWith(context.fixture, "history")) {
    const client = createDetailClient(session);
    client.open((await context.get(client.openPath)).body);
    cursors.push(client);
  }
  return cursors;
}

/** Each herd member's requests: mostly shared keys, and some of its own. */
export function herdPlan(clients, cursors, limit) {
  return Array.from({ length: clients }, (_, index) => ({
    // One client in four has a window of its own.
    sidebar:
      index % 4 === 3
        ? `/api/sessions/sidebar?recentLimit=${limit - 10 - index}`
        : `/api/sessions/sidebar?recentLimit=${limit}`,
    inbox:
      index % 4 === 2
        ? "/api/inbox?summaryMode=retained&includeHidden=true"
        : "/api/inbox?summaryMode=retained",
    detail: cursors[index % cursors.length].fork(),
  }));
}

/** The first planned client of one session, whose place is carried on. */
const firstAt = (plan, path) =>
  plan.find(({ detail }) => detail.path === path).detail;

/** One plan entry for each distinct request, so one client can cost them. */
export function distinctRequests(plan) {
  const unique = (values) => [...new Set(values)];
  return {
    sidebar: unique(plan.map(({ sidebar }) => sidebar)),
    inbox: unique(plan.map(({ inbox }) => inbox)),
    detail: unique(plan.map(({ detail }) => detail.path)).map((path) =>
      firstAt(plan, path),
    ),
  };
}

const answered = {
  sidebar: (body) => pageRows(body).length > 0,
  inbox: (body) => pageRows(body).length > 0,
  detail: (body) => Array.isArray(body.messages),
};

/**
 * While the server is down, append one reply to every followed history. Then
 * start it on the same data and let clients reconnect: one at a time for each
 * distinct request, or the whole herd at once.
 */
export async function measureRestart({
  baseUrl,
  clients,
  cursors,
  herd,
  label,
  profile,
  start,
}) {
  const markers = new Map();
  for (const { session } of cursors) {
    const marker = `${session.key}-${label}`;
    markers.set(session.id, marker);
    await session.appendReply(marker);
  }
  const plan = herdPlan(clients, cursors, profile.pageLimit);
  const spawnedAt = performance.now();
  const deadline = spawnedAt + profile.ceilings.startupMs;
  const violations = [];
  const usableMs = { sidebar: [], inbox: [], detail: [] };
  const ask = async (kind, target) => {
    const response = await reconnectingRequest(`${baseUrl}${target}`, {
      deadline,
      requestMs: profile.ceilings.requestMs,
      usable: answered[kind],
    });
    usableMs[kind].push(round(response.completedAt - spawnedAt, 0));
    return response.body;
  };
  const catchUp = async (client) =>
    violations.push(
      ...client.catchUp(await ask("detail", client.catchUpPath()), [
        markers.get(client.session.id),
      ]),
    );
  const work = async () => {
    if (herd) {
      await Promise.all(
        plan.map(async (member, index) => {
          await wait(index * 5);
          await Promise.all([
            ask("sidebar", member.sidebar),
            ask("inbox", member.inbox),
            catchUp(member.detail),
          ]);
        }),
      );
      return;
    }
    const distinct = distinctRequests(plan);
    for (const target of distinct.sidebar) await ask("sidebar", target);
    for (const target of distinct.inbox) await ask("inbox", target);
    for (const client of distinct.detail) await catchUp(client);
  };
  const [server] = await Promise.all([start(), work()]);
  const requestWork = await server.takeWork();
  const backgroundWork = await settleWork(
    server,
    wait,
    CHANGE_QUIET_MS,
    profile.ceilings.requestMs,
  );
  // The saved places move on, so the next restart resumes from here.
  for (const client of cursors) client.adopt(firstAt(plan, client.path));
  return {
    server,
    evidence: {
      clients: herd ? clients : 1,
      requests: Object.values(usableMs).flat().length,
      usableMs: Object.fromEntries(
        Object.entries(usableMs).map(([kind, values]) => [
          kind,
          { first: Math.min(...values), last: Math.max(...values) },
        ]),
      ),
      violations,
      work: requestWork,
      backgroundWork,
    },
  };
}

/**
 * Every client asks for the same sidebar and Inbox in the same instant. Left
 * to the sockets, one warm read is over before the next request arrives and
 * nothing is there to share; a herd matters once its reads overlap.
 */
export async function measurePageHerd(context, clients) {
  const { get, profile, server } = context;
  const { sidebar, inbox } = pageRequests(profile.pageLimit);
  const targets = Array.from({ length: clients }, () => [sidebar, inbox]);
  const readBoth = () => Promise.all([get(sidebar), get(inbox)]);
  // The first read after a restart also fills caches; compare without that.
  await readBoth();
  const { work: soloWork } = await context.measure(readBoth);
  const { result, work } = await context.measure(async () => {
    await server.gather(clients * 2);
    return Promise.all(
      targets.map((member) => Promise.all(member.map((target) => get(target)))),
    );
  });
  const answers = (kind) =>
    new Set(result.map((member) => JSON.stringify(pageRows(member[kind].body))))
      .size;
  return { clients, distinctAnswers: [answers(0), answers(1)], soloWork, work };
}

/** The reconnected herd follows one more append to each history. */
export async function measureHerdFollow(context, cursors, clients) {
  const { fixture, get, profile, server } = context;
  const query = `/sessions?limit=${profile.pageLimit}`;
  const streams = await Promise.all(
    Array.from({ length: clients }, () =>
      followCollections(server.baseUrl, [query], profile.ceilings.requestMs),
    ),
  );
  const violations = [];
  try {
    const { result: listedMs, work } = await context.measure(async () => {
      const session = selectedWith(fixture, "append")[0];
      const since = performance.now();
      await session.appendReply(`${session.key}-herd`);
      const seen = await Promise.all(
        streams.map((stream) =>
          stream.waitForChange(session.id, since, profile.ceilings.requestMs),
        ),
      );
      return seen.map((at) => round(at - since, 1));
    }, CHANGE_QUIET_MS);
    const markers = new Map();
    for (const { session } of cursors) {
      const since = performance.now();
      markers.set(session.id, `${session.key}-followed`);
      await session.appendReply(markers.get(session.id));
      await streams[0].waitForChange(
        session.id,
        since,
        profile.ceilings.requestMs,
      );
    }
    const members = herdPlan(clients, cursors, profile.pageLimit).map(
      ({ detail }) => detail,
    );
    await context.measure(async () => {}, CHANGE_QUIET_MS);
    const { work: catchUpWork } = await context.measure(async () => {
      await server.gather(members.length);
      await Promise.all(
        members.map(async (client) => {
          const { body } = await get(client.catchUpPath());
          violations.push(
            ...client.catchUp(body, [markers.get(client.session.id)]),
          );
        }),
      );
    });
    for (const [index, client] of cursors.entries())
      client.adopt(members[index]);
    for (const stream of streams) violations.push(...stream.violations());
    violations.push(
      ...(await compareWithCanonical(context, streams[0], query)),
    );
    return { clients, listedMs, violations, work, catchUpWork };
  } finally {
    for (const stream of streams) stream.close();
  }
}

/**
 * Hold the provider database worker as hung storage would, and show that
 * everything which needs no provider database still answers. An update that
 * can only be read through it must stay unseen until it is let go, then arrive.
 */
export async function measureSlowStorage(context, barrierDir) {
  const { fixture, get, profile, server } = context;
  const hold = path.join(barrierDir, "hold");
  const held = () =>
    readFile(path.join(barrierDir, "held"), "utf8").catch(() => "");
  const query = `/sessions?limit=${profile.pageLimit}`;
  const stream = await followCollections(
    server.baseUrl,
    [query],
    profile.ceilings.requestMs,
  );
  const target = (key) =>
    createDetailClient(fixture.selected.get(key)).openPath;
  const queued = fixture.selected.get("append-antigravity");
  // Its title is nowhere but in the provider's database, behind the barrier.
  const queuedTitle = "Queued behind slow storage";
  const isQueuedUpdate = (row) => row.title === queuedTitle;
  try {
    await context.measure(async () => {});
    const heldBefore = await held();
    await writeFile(hold, "");
    let released = false;
    let heldRequestDoneAt = null;
    const heldRequest = get(target("detail-opencode")).then((response) => {
      heldRequestDoneAt = performance.now();
      return { response, beforeRelease: !released };
    });
    heldRequest.catch(() => {});
    const deadline = performance.now() + profile.ceilings.drainMs;
    while ((await held()) === heldBefore) {
      if (performance.now() > deadline)
        throw new Error("No provider database job reached the barrier");
      await wait(20);
    }
    await server.takeWork();
    queued.title = queuedTitle;
    await queued.appendReply(`${queued.key}-queued`);

    const independent = [];
    const started = performance.now();
    await Promise.all(
      Object.entries({
        version: "/api/version",
        ...pageRequests(profile.pageLimit),
        ...Object.fromEntries(
          FILE_ONLY_PROVIDERS.map((provider) => [
            `detail-${provider}`,
            target(`detail-${provider}`),
          ]),
        ),
        "history-claude": target("history-claude"),
        "history-pi": target("history-pi"),
      }).map(async ([name, request]) => {
        const response = await get(request);
        independent.push({
          name,
          ms: round(performance.now() - started, 1),
          bytes: response.bytes,
          beforeRelease: !released,
        });
      }),
    );
    // The queued update's own job must be waiting by the time it is let go.
    await wait(CHANGE_QUIET_MS);
    const during = await server.takeWork();
    const waiting = await server.status();
    const listed = await get(`/api${query}&summaryMode=retained`);
    const stillHeld = await stat(hold).then(
      () => heldRequestDoneAt === null,
      () => false,
    );
    const visibleBeforeRelease =
      stream.rowSeenAt(queued.id, isQueuedUpdate) !== undefined ||
      listed.body.sessions.some(isQueuedUpdate);
    released = true;
    const releasedAt = performance.now();
    await rm(hold);
    const { response, beforeRelease } = await heldRequest;
    const seenAt = await stream.waitForRow(
      queued.id,
      isQueuedUpdate,
      profile.ceilings.requestMs,
    );
    const evidence = (await held()).slice(heldBefore.length).trim().split("\n");
    const { diagnostics } = await server.status();
    return {
      heldOperations: evidence,
      expired: evidence.includes("expired"),
      stillHeld,
      heldRequest: {
        ok: Array.isArray(response.body.messages),
        beforeRelease,
        drainMs: round(heldRequestDoneAt - releasedAt, 1),
      },
      independent,
      queuedUpdate: {
        // Jobs the host holds: the one stopped and those waiting behind it.
        pendingJobs:
          waiting.diagnostics.caches.providerSqliteWorker.pendingJobs,
        // Its own read, which may only be handed to the worker once let go.
        readsWhileHeld: Object.keys(during.lanes.providerSqlite ?? {}).filter(
          (metric) => metric.startsWith("op.antigravity."),
        ),
        visibleBeforeRelease,
        drainMs: round(seenAt - releasedAt, 1),
      },
      violations: stream.violations(),
      eventLoopDelayMaxMs: round(during.diagnostic.eventLoopDelayMaxMs, 1),
      worker: diagnostics.caches.providerSqliteWorker,
    };
  } finally {
    await rm(hold, { force: true });
    stream.close();
  }
}

/** Counters of what each process cache still holds, from `GET /status`. */
function retainedCaches({ diagnostics, memory }) {
  const { caches } = diagnostics;
  return {
    claudeTranscriptBytes: caches.claudeTranscript.retainedSourceBytes,
    claudeTranscriptFiles: caches.claudeTranscript.retainedFiles,
    codexEntryBytes: caches.codexEntries.retainedSourceBytes,
    codexEntries: caches.codexEntries.retainedEntries,
    markdownAugmentBytes: caches.markdownAugments.retainedBytes,
    markdownAugmentEntries: caches.markdownAugments.retainedEntries,
    catalogRows: caches.sessionCatalogWorkingSet.rows,
    catalogBytes: caches.sessionCatalogWorkingSet.estimatedPayloadBytes,
    heapUsedBytes: memory.raw.heapUsed,
    rssBytes: memory.raw.rss,
  };
}

const wholeRead = (session) =>
  `${createDetailClient(session).path}?fullHistory=1&fullHistoryReason=perf-retention`;

/**
 * Whether a cache let go of the session read longest ago and kept the one read
 * last, told by what the server reads from disk to answer for each again.
 */
async function observeEviction({ get, measure }, sessions) {
  const bytesToRead = async (session) => {
    const { work } = await measure(() => get(wholeRead(session)));
    return workTotal(work, `${session.provider}.nativeBytes`);
  };
  const [oldest] = sessions;
  const newestBytes = await bytesToRead(sessions.at(-1));
  const oldestBytes = await bytesToRead(oldest);
  return {
    sourceBytes: oldest.bytes,
    sourcesRead: sessions.length,
    newestBytes,
    oldestBytes,
    // Reading it again made it the newest, so now it is kept.
    oldestAgainBytes: await bytesToRead(oldest),
  };
}

/** Open, append to and push out the same sessions over and over. */
export async function measureRetention(context) {
  const { fixture, get, profile, server } = context;
  const cycles = [];
  const violations = [];
  let budgets = null;
  const evicting = (provider) =>
    [...fixture.selected.values()].filter(
      (session) =>
        session.key.startsWith("evict") && session.provider === provider,
    );
  for (let cycle = 0; cycle < profile.retentionCycles; cycle += 1) {
    for (const session of selectedWith(fixture, "append")) {
      const client = createDetailClient(session);
      violations.push(...client.open((await get(client.openPath)).body));
      const marker = `${session.key}-cycle${cycle}`;
      await session.appendReply(marker);
      const { body } = await get(client.catchUpPath());
      violations.push(...client.catchUp(body, [marker]));
    }
    for (const role of ["detail", "history"])
      for (const session of selectedWith(fixture, role))
        await get(createDetailClient(session).openPath);
    const eviction = {};
    for (const provider of ["claude", "codex"]) {
      const sessions = evicting(provider);
      for (const session of sessions) await get(wholeRead(session));
      eviction[provider] = await observeEviction(context, sessions);
    }
    await wait(CHANGE_QUIET_MS);
    await server.collectGarbage();
    const status = await server.status();
    const { caches } = status.diagnostics;
    budgets = {
      claudeTranscriptBytes: caches.claudeTranscript.budgetBytes,
      codexEntryBytes: caches.codexEntries.budgetBytes,
      catalogRows: caches.sessionCatalogWorkingSet.rowBudget,
      catalogBytes: caches.sessionCatalogWorkingSet.payloadByteBudget,
    };
    cycles.push({ ...retainedCaches(status), eviction });
  }
  return { budgets, cycles, violations };
}
