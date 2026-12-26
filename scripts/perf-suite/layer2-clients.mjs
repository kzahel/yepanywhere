/**
 * The nightly profile's clients. Each keeps what a real one keeps between
 * requests (a stream's revision, a transcript cursor) and records every gap
 * or repeat in what the server then sends it.
 */
import http from "node:http";
import { performance } from "node:perf_hooks";
import { requestJson, wait } from "./process-fixture.mjs";

/** Applies one query's stream frames and notes any that do not follow on. */
export function createCollectionFollower(query) {
  let revision = null;
  let rows = new Map();
  const violations = [];
  return {
    query,
    rows: () => rows,
    revision: () => revision,
    violations,
    /** Returns the ids this frame changed. */
    apply(frame) {
      if (frame.base === null) {
        if (revision !== null && frame.revision <= revision)
          violations.push(`replacement ${frame.revision} after ${revision}`);
        rows = new Map();
      } else if (frame.base !== revision || frame.revision !== revision + 1) {
        violations.push(
          `${frame.base}->${frame.revision} arrived at ${revision}`,
        );
      }
      revision = frame.revision;
      for (const id of frame.removed) rows.delete(id);
      for (const [id, row] of frame.upserts) {
        const next = JSON.stringify(row);
        if (rows.get(id) === next) violations.push(`${id} repeated`);
        rows.set(id, next);
      }
      return frame.upserts.map(([id]) => id);
    },
  };
}

/** Follow retained queries over the collection stream until closed. */
export async function followCollections(baseUrl, queries, timeoutMs) {
  const url = new URL("/api/activity/collections", baseUrl);
  url.searchParams.set("queries", JSON.stringify(queries));
  const followers = new Map(
    queries.map((query) => [query, createCollectionFollower(query)]),
  );
  const changes = [];
  let ended = null;
  const request = http.get(url, { agent: false });
  const response = await new Promise((resolve, reject) => {
    request.setTimeout(timeoutMs, () =>
      request.destroy(new Error("Collection stream did not open")),
    );
    request.once("response", resolve);
    request.once("error", reject);
  });
  request.setTimeout(0);
  request.on("error", (error) => {
    ended ??= error;
  });
  if (response.statusCode !== 200) {
    request.destroy();
    throw new Error(`Collection stream answered ${response.statusCode}`);
  }
  let partial = "";
  response.setEncoding("utf8");
  response.on("data", (text) => {
    const lines = (partial + text).split("\n");
    partial = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const frame = JSON.parse(line);
      const ids = followers.get(frame.query).apply(frame);
      changes.push({
        query: frame.query,
        ids,
        initial: frame.base === null,
        at: performance.now(),
      });
    }
  });
  response.once("close", () => {
    ended ??= new Error("Collection stream closed");
  });
  const waitUntil = async (description, find, limitMs) => {
    const deadline = performance.now() + limitMs;
    while (true) {
      const found = find();
      if (found) return found;
      if (ended) throw ended;
      if (performance.now() > deadline)
        throw new Error(`${description} not seen within ${limitMs} ms`);
      await wait(5);
    }
  };
  await waitUntil(
    "Every first snapshot",
    () => [...followers.values()].every((f) => f.revision() !== null),
    timeoutMs,
  );
  return {
    followers,
    /** When a change to `id` made after `since` first arrived. */
    waitForChange: (id, since, limitMs) =>
      waitUntil(
        `A change to ${id}`,
        () =>
          changes.find(
            (change) =>
              !change.initial && change.at >= since && change.ids.includes(id),
          )?.at,
        limitMs,
      ),
    violations: () =>
      [...followers.values()].flatMap(({ query, violations }) =>
        violations.map((violation) => `${query}: ${violation}`),
      ),
    close() {
      ended ??= new Error("Collection stream closed by the client");
      request.destroy();
    },
  };
}

const messageId = (message) => message.uuid ?? message.id;

/** Occurrences of each expected marker across a reply's messages. */
export function markerCounts(messages, markers) {
  const text = JSON.stringify(
    messages.map((message) => message.message?.content ?? message.content),
    // The rendered copy of a block repeats its text.
    (key, value) => (key === "_html" ? undefined : value),
  );
  return markers.map(
    (marker) => text.match(new RegExp(`${marker}(?![\\w-])`, "g"))?.length ?? 0,
  );
}

/** One client's saved place in one session. */
export function createDetailClient(session) {
  const project = Buffer.from(session.projectPath).toString("base64url");
  const path = `/api/projects/${project}/sessions/${session.id}`;
  let cursor = null;
  return {
    session,
    cursor: () => cursor,
    path,
    openPath: `${path}?tailCompactions=2`,
    catchUpPath: () =>
      `${path}?tailCompactions=2&afterMessageId=${encodeURIComponent(cursor)}`,
    /** Accepts a reply, and says how it differs from exactly `markers`. */
    accept(body, markers) {
      const violations = [];
      const { messages } = body;
      if (cursor !== null && messages.some((m) => messageId(m) === cursor))
        violations.push(`${session.key ?? session.id} repeated its cursor`);
      markerCounts(messages, markers).forEach((count, index) => {
        if (count !== 1)
          violations.push(
            `${session.key ?? session.id} delivered ${markers[index]} ${count} times`,
          );
      });
      if (messages.length) cursor = messageId(messages.at(-1));
      return violations;
    },
    /** A second client starting from this one's place. */
    fork() {
      const copy = createDetailClient(session);
      copy.resumeAt(cursor);
      return copy;
    },
    resumeAt(id) {
      cursor = id;
    },
  };
}

/** Ask until the server answers, as a page does while its server restarts. */
export async function reconnectingRequest(
  url,
  { deadline, requestMs, usable },
) {
  let lastError = null;
  while (performance.now() < deadline) {
    try {
      const response = await requestJson(url, { timeoutMs: requestMs });
      if (usable(response.body))
        return { ...response, completedAt: performance.now() };
      lastError = new Error("answered without the expected content");
    } catch (error) {
      if (error.message.startsWith("Timed out")) throw error;
      lastError = error;
    }
    await wait(25);
  }
  throw new Error(`${url} never became usable: ${lastError?.message}`);
}
