/**
 * The nightly profile's clients. Each keeps what a real one keeps between
 * requests (a stream's revision, a transcript cursor and what came before it)
 * and records every gap or repeat in what the server then sends it.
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

/** One line of the stream, or an error saying what is wrong with it. */
function parseFrame(line, followers) {
  const frame = JSON.parse(line);
  const revision = (value) => Number.isSafeInteger(value);
  if (!followers.has(frame?.query)) throw new Error("it names no open query");
  if (!revision(frame.revision)) throw new Error("it has no revision");
  if (frame.base !== null && !revision(frame.base))
    throw new Error("it has no base");
  if (!Array.isArray(frame.removed)) throw new Error("it lists no removals");
  if (!Array.isArray(frame.upserts) || !frame.upserts.every(Array.isArray))
    throw new Error("it lists no changes");
  return frame;
}

/**
 * Follow retained queries over the collection stream until closed. Whatever
 * ends it early, a broken frame included, rejects every wait on it and is one
 * of its violations.
 */
export async function followCollections(baseUrl, queries, timeoutMs) {
  const url = new URL("/api/activity/collections", baseUrl);
  url.searchParams.set("queries", JSON.stringify(queries));
  const followers = new Map(
    queries.map((query) => [query, createCollectionFollower(query)]),
  );
  const changes = [];
  let ended = null;
  const request = http.get(url, { agent: false });
  const end = (error) => {
    ended ??= error;
    request.destroy();
  };
  const opening = setTimeout(
    () => request.destroy(new Error("Collection stream did not open")),
    timeoutMs,
  );
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      request.once("response", resolve);
      // Stays attached: later errors end the stream instead.
      request.on("error", (error) => {
        ended ??= error;
        reject(error);
      });
    });
  } finally {
    clearTimeout(opening);
  }
  response.on("error", end);
  response.once("close", () => end(new Error("Collection stream closed")));
  if (response.statusCode !== 200) {
    request.destroy();
    throw new Error(`Collection stream answered ${response.statusCode}`);
  }
  let partial = "";
  response.setEncoding("utf8");
  response.on("data", (text) => {
    if (ended) return;
    const lines = (partial + text).split("\n");
    partial = lines.pop();
    try {
      for (const line of lines.filter(Boolean)) {
        const frame = parseFrame(line, followers);
        const ids = followers.get(frame.query).apply(frame);
        changes.push({
          query: frame.query,
          ids,
          rows: new Map(frame.upserts),
          initial: frame.base === null,
          at: performance.now(),
        });
      }
    } catch (error) {
      end(new Error(`Malformed collection frame: ${error.message}`));
    }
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
  /** When a frame first carried a row of `id` that `matches`. */
  const rowSeenAt = (id, matches) =>
    changes.find(({ rows }) => rows.has(id) && matches(rows.get(id)))?.at;
  let closed = false;
  try {
    await waitUntil(
      "Every first snapshot",
      () => [...followers.values()].every((f) => f.revision() !== null),
      timeoutMs,
    );
  } catch (error) {
    request.destroy();
    throw error;
  }
  return {
    followers,
    rowSeenAt,
    waitForRow: (id, matches, limitMs) =>
      waitUntil(`A row of ${id}`, () => rowSeenAt(id, matches), limitMs),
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
    violations: () => [
      ...[...followers.values()].flatMap(({ query, violations }) =>
        violations.map((violation) => `${query}: ${violation}`),
      ),
      ...(ended && !closed ? [ended.message] : []),
    ],
    close() {
      closed = true;
      end(new Error("Collection stream closed by the client"));
    },
  };
}

const messageId = (message) => message.uuid ?? message.id;

const messageText = (messages) =>
  JSON.stringify(
    messages.map((message) => message.message?.content ?? message.content),
    // The rendered copy of a block repeats its text.
    (key, value) => (key === "_html" ? undefined : value),
  );

/** Occurrences of each expected marker across a reply's messages. */
export function markerCounts(messages, markers) {
  const text = messageText(messages);
  return markers.map(
    (marker) => text.match(new RegExp(`${marker}(?![\\w-])`, "g"))?.length ?? 0,
  );
}

/**
 * What a client shows of one message, whichever way its provider's messages
 * are shaped: who said it, and its text without differences in whitespace. Only
 * text blocks are text. Any other, such as thinking, is named instead, whatever
 * it says, so that it neither passes for the reply nor goes unnoticed.
 */
export function readMessage(message) {
  const content = message.message?.content ?? message.content ?? "";
  const text = [content]
    .flat()
    .map((block) =>
      typeof block === "string"
        ? block
        : block.type === "text"
          ? block.text
          : `[${block.type}]`,
    )
    .join(" ");
  return {
    role: message.message?.role ?? message.role ?? message.type,
    text: text.replace(/\s+/g, " ").trim(),
  };
}

/** One client's saved place in one session, and all it was ever sent. */
export function createDetailClient(session) {
  const project = Buffer.from(session.projectPath).toString("base64url");
  const path = `/api/projects/${project}/sessions/${session.id}`;
  const name = session.key ?? session.id;
  let cursor = null;
  let received = new Map();
  /** Takes delivery of `messages`; each may arrive once, ever. */
  const receive = (messages) => {
    const violations = [];
    for (const message of messages) {
      const id = messageId(message);
      if (!id) violations.push(`${name} delivered a message without an id`);
      else if (id === cursor) violations.push(`${name} repeated its cursor`);
      else if (received.has(id))
        violations.push(`${name} delivered ${id} again`);
      else received.set(id, message);
    }
    if (messages.length) cursor = messageId(messages.at(-1));
    return violations;
  };
  return {
    session,
    cursor: () => cursor,
    path,
    openPath: `${path}?tailCompactions=2`,
    catchUpPath: () =>
      `${path}?tailCompactions=2&afterMessageId=${encodeURIComponent(cursor)}`,
    /** The first answer: whatever its tail holds is this client's place. */
    open: (body) => receive(body.messages),
    /** A later answer, which may hold only messages not sent before. */
    follow: (body) => receive(body.messages),
    /**
     * An answer after which exactly `markers` were appended: those messages,
     * in that order and word for word, and nothing older, repeated, left out
     * or said by another.
     */
    catchUp({ messages }, markers) {
      const violations = receive(messages);
      const expected = markers.flatMap((marker) =>
        session.replyMessages(marker),
      );
      if (messages.length !== expected.length)
        violations.push(
          `${name} delivered ${messages.length} messages, not ${expected.length}`,
        );
      const shown = ({ role, text }) => `${role} "${text.slice(0, 200)}"`;
      for (const [index, message] of messages.entries()) {
        const actual = readMessage(message);
        const wanted = expected[index];
        if (actual.role !== wanted?.role || actual.text !== wanted.text)
          violations.push(
            `${name} delivered ${shown(actual)} as message ${index}, not ${wanted ? shown(wanted) : "nothing"}`,
          );
      }
      return violations;
    },
    /** How often each marker has been delivered since the first answer. */
    delivered: (markers) => markerCounts([...received.values()], markers),
    /** A second client starting from this one's place. */
    fork() {
      const copy = createDetailClient(session);
      copy.adopt(this);
      return copy;
    },
    /** Move to where `other` is, having received what it has. */
    adopt(other) {
      ({ cursor, received } = other.place());
    },
    place: () => ({ cursor, received: new Map(received) }),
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
