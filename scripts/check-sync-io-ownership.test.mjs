import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkLedger,
  classifyFileDomain,
  entryKey,
  findSyncIoSites,
} from "./check-sync-io-ownership.mjs";

const HOT_FILE = "packages/server/src/sessions/probe.ts";
const AUX_FILE = "packages/server/src/services/other.ts";
const WORKER_FILE = "packages/server/src/storage/provider-sqlite-worker.mjs";

test("detects direct, aliased, namespace, bracket, require, and escaped sync fs/subprocess sites", () => {
  const source = `
    import { readFileSync as readNow, statSync } from "node:fs";
    import * as nodeFs from "node:fs";
    import { execSync as runCmd } from "node:child_process";
    import cp from "node:child_process";
    import { createRequire } from "node:module";
    import type { Stats } from "node:fs";

    function directAndAliased(p: string): Stats | null {
      const text = readNow(p, "utf8");
      const viaNs = nodeFs.existsSync(p);
      const viaBracket = nodeFs["lstatSync"](p);
      const alias = nodeFs.readdirSync;
      alias(p);
      const { writeFileSync: writeNow } = nodeFs;
      writeNow(p, text);
      return viaNs && viaBracket ? null : null;
    }

    function escapedBindings(paths: string[]) {
      paths.map(statSync);
      const holder = { check: nodeFs.accessSync };
      return holder;
    }

    function viaRequire(p: string) {
      const req = createRequire(import.meta.url);
      const { spawnSync: sp } = req("node:child_process");
      sp("echo", ["hi"]);
      runCmd("echo");
      cp.execFileSync("echo", ["ok"]);
    }

    function typeOnlyCheck() {
      type R = typeof statSync;
      return typeof nodeFs.existsSync === "function" ? (null as R | null) : null;
    }
  `;

  const sites = findSyncIoSites(HOT_FILE, source);
  const summary = sites.map(
    (s) => `${s.section}:${s.owner}:${s.api}:${s.mode}`,
  );
  assert.deepEqual(summary, [
    "hotPathFs:directAndAliased:readFileSync:call",
    "hotPathFs:directAndAliased:existsSync:call",
    "hotPathFs:directAndAliased:lstatSync:call",
    "hotPathFs:directAndAliased:readdirSync:call",
    "hotPathFs:directAndAliased:writeFileSync:call",
    "hotPathFs:escapedBindings:statSync:escape",
    "hotPathFs:escapedBindings:accessSync:escape",
    "subprocess:viaRequire:spawnSync:call",
    "subprocess:viaRequire:execSync:call",
    "subprocess:viaRequire:execFileSync:call",
  ]);
});

test("classifies hot-path, startup/auxiliary, and excluded worker domains", () => {
  assert.equal(classifyFileDomain(HOT_FILE).category, "hot-path");
  assert.equal(classifyFileDomain(AUX_FILE).category, "startup-or-auxiliary");
  assert.equal(classifyFileDomain(WORKER_FILE).category, "excluded");
  assert.equal(
    classifyFileDomain("packages/server/src/session-sandbox-port-broker.mjs")
      .category,
    "excluded",
  );
  assert.equal(
    classifyFileDomain("packages/server/src/cli.ts").category,
    "excluded",
  );

  // Startup/auxiliary files leave sync fs untracked but still enforce subprocess calls.
  const auxSites = findSyncIoSites(
    AUX_FILE,
    `
      import { readFileSync } from "node:fs";
      import { execFileSync } from "node:child_process";
      export function init(p: string) {
        readFileSync(p, "utf8");
        execFileSync("git", ["status"]);
      }
    `,
  );
  assert.deepEqual(
    auxSites.map((s) => `${s.section}:${s.api}`),
    ["untrackedFs:readFileSync", "subprocess:execFileSync"],
  );
});

const reason = "Legacy synchronous call tracked for shrink-only migration.";

test("checkLedger accepts matching counts, offers to lower surpluses, and ignores excluded workers", () => {
  const sites = [
    {
      file: HOT_FILE,
      owner: "load",
      api: "statSync",
      section: "hotPathFs",
      domain: "hot-path",
    },
    {
      file: WORKER_FILE,
      owner: "run",
      api: "realpathSync",
      section: "hotPathFs",
      domain: "excluded",
    },
  ];
  const key = entryKey(sites[0]);
  const ledger = {
    hotPathFs: { [key]: { count: 2, reason } },
    subprocess: {},
  };
  assert.deepEqual(checkLedger(ledger, sites), {
    errors: [],
    lowerable: [{ section: "hotPathFs", key, count: 1, recorded: 2 }],
  });
});

test("checkLedger rejects new hot-path entries, owner/API shifts, count growth, and short reasons", () => {
  const siteA = {
    file: HOT_FILE,
    owner: "load",
    api: "statSync",
    section: "hotPathFs",
    domain: "hot-path",
  };
  const keyA = entryKey(siteA);

  // Unrecorded hot-path entry fails.
  const unrecorded = checkLedger({ hotPathFs: {}, subprocess: {} }, [siteA]);
  assert.equal(unrecorded.errors.length, 1);
  assert.match(unrecorded.errors[0], /unrecorded hotPathFs call/);

  // Count growth fails.
  const grown = checkLedger(
    { hotPathFs: { [keyA]: { count: 1, reason } }, subprocess: {} },
    [siteA, siteA],
  );
  assert.equal(grown.errors.length, 1);
  assert.match(grown.errors[0], /exceeds recorded 1/);

  // Moving to a different owner function fails because keys include owner.
  const movedOwner = checkLedger(
    { hotPathFs: { [keyA]: { count: 1, reason } }, subprocess: {} },
    [{ ...siteA, owner: "otherFn" }],
  );
  assert.equal(movedOwner.errors.length, 1);
  assert.match(movedOwner.errors[0], /otherFn::statSync/);

  // Short reason fails.
  const shortReason = checkLedger(
    {
      hotPathFs: { [keyA]: { count: 1, reason: "too short" } },
      subprocess: {},
    },
    [siteA],
  );
  assert.equal(shortReason.errors.length, 1);
  assert.match(shortReason.errors[0], /needs "reason"/);
});
