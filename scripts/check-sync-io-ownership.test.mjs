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

test("detects direct, aliased, namespace, bracket, inline require, namespace createRequire, re-export, and escaped sites", () => {
  const source = `
    import { readFileSync as readNow, statSync } from "node:fs";
    import * as nodeFs from "node:fs";
    import { execSync as runCmd } from "node:child_process";
    import cp from "node:child_process";
    import * as nodeMod from "node:module";
    import type { Stats } from "node:fs";

    export { writeFileSync } from "node:fs";
    export { readNow };
    export const exportedStat = nodeFs.lstatSync;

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

    function viaRequireAndNamespaceCreateRequire(p: string) {
      require("node:fs").readFileSync(p, "utf8");
      const req = nodeMod.createRequire(import.meta.url);
      const { spawnSync: sp } = req("node:child_process");
      sp("echo", ["hi"]);
      nodeMod.createRequire(import.meta.url)("node:fs").statSync(p);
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
    "hotPathFs:<module>:writeFileSync:reexport",
    "hotPathFs:<module>:readFileSync:reexport",
    "hotPathFs:<module>:lstatSync:reexport",
    "hotPathFs:directAndAliased:readFileSync:call",
    "hotPathFs:directAndAliased:existsSync:call",
    "hotPathFs:directAndAliased:lstatSync:call",
    "hotPathFs:directAndAliased:readdirSync:call",
    "hotPathFs:directAndAliased:writeFileSync:call",
    "hotPathFs:escapedBindings:statSync:escape",
    "hotPathFs:escapedBindings:accessSync:escape",
    "hotPathFs:viaRequireAndNamespaceCreateRequire:readFileSync:call",
    "subprocess:viaRequireAndNamespaceCreateRequire:spawnSync:call",
    "hotPathFs:viaRequireAndNamespaceCreateRequire:statSync:call",
    "subprocess:viaRequireAndNamespaceCreateRequire:execSync:call",
    "subprocess:viaRequireAndNamespaceCreateRequire:execFileSync:call",
  ]);
});

test("respects lexical scope shadowing and 2-pass closure/later-declaration resolution", () => {
  const source = `
    import { statSync, readFileSync } from "node:fs";
    import * as fs from "node:fs";

    function shadowedParam(statSync: (p: string) => number) {
      return statSync("safe");
    }

    function shadowedLocal() {
      const readFileSync = () => "local";
      const fs = { existsSync: () => true };
      return [readFileSync(), fs.existsSync()];
    }

    function shadowedLaterLocal() {
      const invoke = () => statSync("safe");
      const statSync = () => 0;
      return invoke();
    }

    function shadowedNestedFn() {
      function statSync() { return 0; }
      return statSync();
    }

    function closesOverLaterBinding(p: string) {
      return lateRead(p, "utf8");
    }
    const lateRead = fs.readFileSync;

    function realOuterCall(p: string) {
      return statSync(p);
    }
  `;

  const sites = findSyncIoSites(HOT_FILE, source);
  assert.deepEqual(
    sites.map((s) => `${s.owner}:${s.api}:${s.mode}`),
    ["closesOverLaterBinding:readFileSync:call", "realOuterCall:statSync:call"],
  );
});

test("classifies hot-path (including provider adapters), startup/auxiliary, and excluded worker domains", () => {
  assert.equal(classifyFileDomain(HOT_FILE).category, "hot-path");
  assert.equal(
    classifyFileDomain("packages/server/src/sdk/providers/antigravity.ts")
      .category,
    "hot-path",
  );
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
