import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  filterCodexConfigToml,
  prepareCodexBootHome,
} from "../../../src/sdk/providers/codex-boot-home.js";
import { parseApiClient } from "../../../src/sessions/session-boot-instructions.js";
import { closeProviderSqliteWorker } from "../../../src/storage/provider-sqlite-worker-host.js";
import { openSqliteOrThrow } from "../../../src/storage/sqlite.js";

const scratch = await mkdtemp(join(tmpdir(), "ya-codex-boot-home-"));
afterAll(() => rm(scratch, { recursive: true }));

async function operatorHome(name: string): Promise<string> {
  const home = join(scratch, name, "operator");
  await mkdir(join(home, "rules"), { recursive: true });
  await writeFile(join(home, "auth.json"), "{}");
  await writeFile(join(home, "AGENTS.md"), "operator boot");
  await writeFile(
    join(home, "config.toml"),
    'model = "m"\ndeveloper_instructions = """\nsecret\n"""\n[hooks.state]\nx = 1\n[features]\nhooks = true\n',
  );
  return home;
}

describe("parseApiClient", () => {
  it("folds *-review and *-reviewer tags into review while leaving other tags intact", () => {
    expect(parseApiClient("review")).toBe("review");
    expect(parseApiClient("Review")).toBe("review");
    expect(parseApiClient("reviewer")).toBe("review");
    expect(parseApiClient("claude-review")).toBe("review");
    expect(parseApiClient("neon-reviewer")).toBe("review");
    expect(parseApiClient("astra-ask-review")).toBe("review");
    expect(parseApiClient("codex_review")).toBe("review");
    expect(parseApiClient("subagent")).toBe("subagent");
    expect(parseApiClient("htr-listen")).toBe("htr-listen");
    expect(parseApiClient(undefined)).toBeUndefined();
  });
});

describe("Codex boot homes", () => {
  it("carries login, rules, rollouts and filtered config, never the operator boot", async () => {
    const operator = await operatorHome("fresh");
    const homeRoot = join(scratch, "fresh", "boot-homes");
    const home = await prepareCodexBootHome(
      { source: { text: "" }, apiClient: "learn-harness", homeRoot },
      operator,
    );
    expect(home).toBe(join(homeRoot, "codex", "learn-harness"));
    for (const entry of ["auth.json", "rules", "sessions"])
      expect(await readlink(join(home, entry))).toBe(join(operator, entry));
    await expect(lstat(join(home, "AGENTS.md"))).rejects.toThrow();
    const config = await readFile(join(home, "config.toml"), "utf8");
    expect(config).toContain('model = "m"');
    expect(config).toContain("[features]\nhooks = true");
    expect(config).not.toContain("secret");
    expect(config).not.toContain("hooks.state");
    // A second launch reuses the same home.
    expect(
      await prepareCodexBootHome(
        { source: { text: "x" }, apiClient: "learn-harness", homeRoot },
        operator,
      ),
    ).toBe(home);
  });

  it("refuses a directory it did not make or made for another client", async () => {
    const operator = await operatorHome("foreign");
    const homeRoot = join(scratch, "foreign", "boot-homes");
    await mkdir(join(homeRoot, "codex", "someone"), { recursive: true });
    await expect(
      prepareCodexBootHome(
        { source: { text: "" }, apiClient: "someone", homeRoot },
        operator,
      ),
    ).rejects.toThrow(/Boot home not owned by this client/);
    await prepareCodexBootHome({ source: { text: "" }, homeRoot }, operator);
    await writeFile(
      join(homeRoot, "codex", "_default", ".ya-boot-home"),
      JSON.stringify({ schema: 1, provider: "codex", apiClient: "_default" }),
    );
    await expect(
      prepareCodexBootHome({ source: { text: "" }, homeRoot }, operator),
    ).rejects.toThrow(/for another client/);
  });

  it("refuses rather than removes a real directory where a link belongs", async () => {
    const operator = await operatorHome("rollouts");
    const homeRoot = join(scratch, "rollouts", "boot-homes");
    const home = await prepareCodexBootHome(
      { source: { text: "" }, apiClient: "c", homeRoot },
      operator,
    );
    await rm(join(home, "sessions"));
    await mkdir(join(home, "sessions"));
    await writeFile(join(home, "sessions", "rollout.jsonl"), "{}");
    await expect(
      prepareCodexBootHome(
        { source: { text: "" }, apiClient: "c", homeRoot },
        operator,
      ),
    ).rejects.toThrow(/directory, not a link/);
    expect(
      await readFile(join(home, "sessions", "rollout.jsonl"), "utf8"),
    ).toBe("{}");
  });
});

describe("Codex boot home thread index", () => {
  afterEach(closeProviderSqliteWorker);

  const SCHEMA = `PRAGMA journal_mode = WAL;
    CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY);
    CREATE TABLE backfill_state (id INTEGER PRIMARY KEY, status TEXT NOT NULL,
      last_watermark TEXT, last_success_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE remote_control_enrollments (server_id TEXT);`;

  function writeIndex(
    home: string,
    status: string,
    titles: [string, string][],
  ) {
    const db = openSqliteOrThrow(join(home, "state_5.sqlite"));
    db.exec(SCHEMA);
    db.cached("INSERT INTO backfill_state VALUES (1, ?, NULL, NULL, 1)").run(
      status,
    );
    for (const row of titles)
      db.cached("INSERT INTO threads VALUES (?, ?)").run(...row);
    db.exec("INSERT INTO remote_control_enrollments VALUES ('private')");
    // Left open: the operator's own Codex usually holds uncheckpointed rows.
    return db;
  }

  function readIndex(home: string) {
    const db = openSqliteOrThrow(join(home, "state_5.sqlite"));
    try {
      return {
        status: db
          .cached("SELECT status FROM backfill_state")
          .get<{ status: string }>()?.status,
        threads: db
          .cached("SELECT id, title FROM threads ORDER BY id")
          .all<{ id: string; title: string }>()
          .map((row) => [row.id, row.title]),
        enrollments: db.cached("SELECT * FROM remote_control_enrollments").all()
          .length,
      };
    } finally {
      db.close();
    }
  }

  const launch = (operator: string, homeRoot: string) =>
    prepareCodexBootHome(
      { source: { text: "" }, apiClient: "c", homeRoot },
      operator,
    );

  it("starts new homes with the finished index and no private rows, even when launched together", async () => {
    const operator = await operatorHome("index-new");
    const db = writeIndex(operator, "complete", [["a", "A"]]);
    const homeRoot = join(scratch, "index-new", "boot-homes");
    const [home] = await Promise.all([
      launch(operator, homeRoot),
      launch(operator, homeRoot),
    ]);
    db.close();
    expect(readIndex(home)).toEqual({
      status: "complete",
      threads: [["a", "A"]],
      enrollments: 0,
    });
    expect(
      (await readdir(home)).filter((name) => name.startsWith(".thread-index")),
    ).toEqual([]);
  });

  it("finishes an interrupted index in place, keeping its rows", async () => {
    const operator = await operatorHome("index-interrupted");
    const homeRoot = join(scratch, "index-interrupted", "boot-homes");
    const home = await launch(operator, homeRoot);
    const own = writeIndex(home, "running", [["a", "own"]]);
    const db = writeIndex(operator, "complete", [
      ["a", "operator"],
      ["b", "B"],
    ]);
    await launch(operator, homeRoot);
    db.close();
    own.close();
    expect(readIndex(home)).toEqual({
      status: "complete",
      threads: [
        ["a", "own"],
        ["b", "B"],
      ],
      enrollments: 1,
    });
  });

  it("leaves indexing to Codex when the operator's index is unfinished or unreadable", async () => {
    const operator = await operatorHome("index-unusable");
    const homeRoot = join(scratch, "index-unusable", "boot-homes");
    writeIndex(operator, "running", [["a", "A"]]).close();
    const home = await launch(operator, homeRoot);
    expect(existsSync(join(home, "state_5.sqlite"))).toBe(false);
    await writeFile(join(operator, "state_6.sqlite"), "not a database");
    expect(await launch(operator, homeRoot)).toBe(home);
    expect(existsSync(join(home, "state_6.sqlite"))).toBe(false);
  });
});

describe("filterCodexConfigToml", () => {
  it("drops top-level instruction keys and hooks tables only", () => {
    expect(
      filterCodexConfigToml(
        [
          'instructions = "a"',
          "model_instructions_file = '/x'",
          "hooks.stop = 1",
          'model = "keep"',
          "[[hooks.pre]]",
          'command = "x"',
          '[projects."/p"]',
          'trust_level = "trusted"',
          'developer_instructions = "kept: not top level"',
        ].join("\n"),
      ),
    ).toBe(
      [
        'model = "keep"',
        '[projects."/p"]',
        'trust_level = "trusted"',
        'developer_instructions = "kept: not top level"',
      ].join("\n"),
    );
  });
});
