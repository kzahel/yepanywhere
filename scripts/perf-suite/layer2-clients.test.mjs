import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  createCollectionFollower,
  createDetailClient,
  followCollections,
  markerCounts,
} from "./layer2-clients.mjs";
import { requestJson } from "./process-fixture.mjs";

const frame = (base, revision, upserts = [], removed = []) => ({
  base,
  revision,
  upserts,
  removed,
});

test("a follower accepts frames that follow on, across a replacement", () => {
  const follower = createCollectionFollower("sidebar");
  follower.apply(
    frame(null, 1, [
      ["a", { n: 1 }],
      ["b", { n: 1 }],
    ]),
  );
  assert.deepEqual(follower.apply(frame(1, 2, [["a", { n: 2 }]], ["b"])), [
    "a",
  ]);
  assert.deepEqual([...follower.rows().keys()], ["a"]);
  follower.apply(frame(null, 9, [["c", {}]]));
  assert.deepEqual([...follower.rows().keys()], ["c"]);
  assert.deepEqual(follower.violations, []);
});

test("a follower reports a missed, repeated and out-of-date frame", () => {
  const follower = createCollectionFollower("inbox");
  follower.apply(frame(null, 4, [["a", { n: 1 }]]));
  follower.apply(frame(5, 6));
  assert.equal(follower.violations.length, 1, "missed 5");
  follower.apply(frame(6, 7, [["a", { n: 1 }]]));
  assert.match(follower.violations[1], /a repeated/);
  follower.apply(frame(null, 7));
  assert.match(follower.violations[2], /replacement 7 after 7/);
});

const reply = (id, text, role = "assistant") => ({
  uuid: id,
  type: role,
  message: { role, content: [{ type: "text", text, _html: `<p>${text}</p>` }] },
});
const replyMessages = (marker) => [{ role: "assistant", text: marker }];

test("markers are counted whole, and not again in their rendered copy", () => {
  const messages = [
    { uuid: "1", message: { content: [{ text: "x-1 done", _html: "x-1" }] } },
    { id: "2", content: "x-10 and x-1a" },
  ];
  assert.deepEqual(markerCounts(messages, ["x-1", "x-10", "x-2"]), [1, 1, 0]);
});

const opened = (session, id = "m1") => {
  const client = createDetailClient(session);
  assert.deepEqual(client.open({ messages: [reply(id, "opening")] }), []);
  return client;
};

test("catching up delivers the new messages and nothing else", () => {
  const session = {
    id: "s",
    key: "append-pi",
    projectPath: "/p",
    replyMessages,
  };
  const client = opened(session);
  assert.match(client.catchUpPath(), /afterMessageId=m1$/);
  const fork = client.fork();
  const catchUp = (from, messages, markers) =>
    from.catchUp({ messages }, markers).join("; ");
  assert.equal(catchUp(client, [reply("m2", "two")], ["two"]), "");
  assert.equal(client.cursor(), "m2");
  assert.equal(fork.cursor(), "m1", "a fork keeps its own place");
  assert.match(catchUp(fork.fork(), [], ["two"]), /0 messages, not 1/);
  assert.match(
    catchUp(fork.fork(), [reply("m2", "two two")], ["two"]),
    /assistant "two two" as message 0, not assistant "two"/,
  );
  assert.match(
    catchUp(fork.fork(), [reply("m1", "opening"), reply("m2", "two")], ["two"]),
    /repeated its cursor/,
  );
  assert.match(
    catchUp(client, [reply("m1", "opening"), reply("m3", "three")], ["three"]),
    /delivered m1 again/,
  );
  assert.match(
    catchUp(
      opened(session),
      [reply("m0", "older"), reply("m2", "two")],
      ["two"],
    ),
    /delivered 2 messages, not 1/,
    "a message this client never saw is still not new",
  );
  assert.match(
    catchUp(
      opened(session),
      [reply("m3", "three"), reply("m2", "two")],
      ["two", "three"],
    ),
    /assistant "three" as message 0, not assistant "two"/,
    "out of order",
  );
});

test("a message must be the expected one, not only mention it", () => {
  const session = { id: "s", key: "s", projectPath: "/p", replyMessages };
  const catchUp = (...messages) =>
    opened(session).catchUp({ messages }, ["two"]);
  assert.deepEqual(catchUp(reply("m2", " two\n")), []);
  assert.deepEqual(
    catchUp({ id: "m2", type: "assistant", content: "two" }),
    [],
  );
  assert.deepEqual(catchUp(reply("m2", "two", "user")), [
    's delivered user "two" as message 0, not assistant "two"',
  ]);
  assert.deepEqual(catchUp(reply("m2", "stale text, then two")), [
    's delivered assistant "stale text, then two" as message 0, not assistant "two"',
  ]);
  const thought = reply("m2", "two");
  thought.message.content[0].type = "thinking";
  assert.deepEqual(catchUp(thought), [
    's delivered assistant "[thinking]" as message 0, not assistant "two"',
  ]);
  const withTool = reply("m2", "two");
  withTool.message.content.push({ type: "tool_use", name: "Bash" });
  assert.match(catchUp(withTool)[0], /assistant "two \[tool_use\]"/);
});

test("a prompt written with a reply belongs to what is caught up", () => {
  const client = opened({
    id: "s",
    projectPath: "/p",
    replyMessages: (marker) => [
      { role: "user", text: "Continue" },
      ...replyMessages(marker),
    ],
  });
  const messages = [reply("m2", "Continue", "user"), reply("m3", "two")];
  assert.match(
    client.fork().catchUp({ messages: messages.toReversed() }, ["two"])[0],
    /assistant "two" as message 0, not user "Continue"/,
  );
  assert.deepEqual(client.catchUp({ messages }, ["two"]), []);
  assert.deepEqual(client.delivered(["two", "three"]), [1, 0]);
  assert.match(
    client.follow({ messages: [reply("m3", "two")] })[0],
    /repeated its cursor/,
  );
});

/** A server that answers every request with `respond`, until `operation` ends. */
async function withServer(respond, operation) {
  const server = http.createServer(respond);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await operation(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const line = (value) => `${JSON.stringify(value)}\n`;
const first = { query: "/inbox", ...frame(null, 1, [["a", { n: 1 }]]) };

test("a broken stream frame is reported, never thrown from the socket", async () => {
  const broken = {
    "not JSON": "{nope\n",
    "an unknown query": line({ ...first, query: "/other" }),
    "no removals": line({ ...first, removed: undefined }),
    "no changes": line({ ...first, upserts: {} }),
    "no revision": line({ ...first, revision: "2" }),
    null: line(null),
  };
  for (const [label, text] of Object.entries(broken)) {
    let send;
    await withServer(
      (_, response) => {
        response.write(line(first));
        send = () => response.write(text);
      },
      async (url) => {
        const stream = await followCollections(url, ["/inbox"], 2_000);
        const waiting = stream.waitForChange("b", 0, 2_000);
        send();
        await assert.rejects(waiting, /Malformed collection frame/, label);
        assert.match(stream.violations().join(), /Malformed/, label);
        stream.close();
      },
    );
  }
});

test("a stream that ends or never begins is an error, closing it is not", async () => {
  await withServer(
    (_, response) => response.end(line(first)),
    async (url) => {
      const stream = await followCollections(url, ["/inbox"], 2_000);
      await assert.rejects(
        stream.waitForChange("b", 0, 2_000),
        /Collection stream closed/,
      );
      assert.equal(stream.violations().length, 1);
    },
  );
  await withServer(
    (_, response) => response.write(line(first)),
    async (url) => {
      const stream = await followCollections(url, ["/inbox"], 2_000);
      stream.close();
      assert.deepEqual(stream.violations(), []);
    },
  );
  for (const respond of [
    () => {},
    (_, response) => response.writeHead(200).flushHeaders(),
    (_, response) => response.writeHead(500).end(),
  ])
    await withServer(respond, (url) =>
      assert.rejects(followCollections(url, ["/inbox"], 100)),
    );
});

test("a request is given up at its deadline, however its body stalls", async () => {
  const stalls = {
    "no answer": () => {},
    "half a body": (_, response) => response.write('{"half":'),
    "a trickle": (_, response) => {
      const timer = setInterval(() => response.write(" "), 10);
      response.on("close", () => clearInterval(timer));
    },
  };
  for (const [label, respond] of Object.entries(stalls))
    await withServer(respond, async (url) => {
      const started = performance.now();
      await assert.rejects(
        requestJson(url, { timeoutMs: 150 }),
        /Timed out/,
        label,
      );
      assert.ok(performance.now() - started < 2_000, label);
    });
  await withServer(
    (_, response) => {
      response.writeHead(200, { "Content-Length": 50 }).write("{");
      setTimeout(() => response.destroy(), 20);
    },
    (url) =>
      assert.rejects(
        requestJson(url, { timeoutMs: 5_000 }),
        /aborted|cut short|ECONNRESET/,
      ),
  );
});
