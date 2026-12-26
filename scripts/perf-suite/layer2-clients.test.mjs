import assert from "node:assert/strict";
import test from "node:test";
import {
  createCollectionFollower,
  createDetailClient,
  markerCounts,
} from "./layer2-clients.mjs";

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

const reply = (id, text) => ({ uuid: id, message: { content: text } });

test("markers are counted whole, and not again in their rendered copy", () => {
  const messages = [
    { uuid: "1", message: { content: [{ text: "x-1 done", _html: "x-1" }] } },
    { id: "2", content: "x-10 and x-1a" },
  ];
  assert.deepEqual(markerCounts(messages, ["x-1", "x-10", "x-2"]), [1, 1, 0]);
});

test("a detail client notices a missed, doubled and repeated reply", () => {
  const session = { id: "s", key: "append-pi", projectPath: "/p" };
  const client = createDetailClient(session);
  assert.deepEqual(client.accept({ messages: [reply("m1", "one")] }, []), []);
  assert.match(client.catchUpPath(), /afterMessageId=m1$/);
  const fork = client.fork();
  assert.deepEqual(
    client.accept({ messages: [reply("m2", "two")] }, ["two"]),
    [],
  );
  assert.equal(client.cursor(), "m2");
  assert.equal(fork.cursor(), "m1");
  assert.match(fork.accept({ messages: [] }, ["two"])[0], /two 0 times/);
  assert.match(
    client.accept({ messages: [reply("m3", "three three")] }, ["three"])[0],
    /three 2 times/,
  );
  assert.match(
    client.accept({ messages: [reply("m3", "three")] }, [])[0],
    /repeated its cursor/,
  );
});
