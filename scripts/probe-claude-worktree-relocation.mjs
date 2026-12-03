#!/usr/bin/env node
// Qualifies topics/session-identity.md#claude-transcript-relocation.
//
// Claude Code renames a session's transcript into the project folder of the
// directory it works in when the session enters or leaves a worktree. YA's
// binding follows a verified move; before it did, every step from 2 on hid
// the session or refused its resume. This probe drives an isolated source
// server through that sequence with synthetic transcripts and reports, after
// each step, where the file is, where YA's binding points, whether the
// session is listed, and what resume answers. Every step should be listed
// with a complete Inbox, and both resumes accepted.
//
//   node scripts/probe-claude-worktree-relocation.mjs [--store home|config-dir]
//   node scripts/probe-claude-worktree-relocation.mjs --real-claude
//
// --store home (default) isolates the Claude store with HOME, so YA launches
// Claude without CLAUDE_CONFIG_DIR as the default install does. config-dir
// sets CLAUDE_CONFIG_DIR, which lets YA name the transcript folder directly
// instead of relying on Claude's id search.
// --real-claude instead runs the bundled Claude Code CLI (Haiku, a few cents)
// in scratch repositories against the operator's ~/.claude to observe the
// native relocation and resume behaviour; it removes its project folders.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const store = args.includes("--store")
  ? args[args.indexOf("--store") + 1]
  : "home";
if (!["home", "config-dir"].includes(store)) throw new Error("bad --store");

/** Claude's project-folder name for a working directory. */
const folderName = (cwd) => cwd.replace(/[/.]/g, "-");

function git(cwd, ...gitArgs) {
  return execFileSync("git", gitArgs, { cwd, encoding: "utf8" });
}

function scratchRepo(root) {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(
    repo,
    "-c",
    "user.name=probe",
    "-c",
    "user.email=probe@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  return repo;
}

function transcriptFacts(file) {
  const rows = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const last = (type) => rows.filter((row) => row.type === type).at(-1);
  return {
    lines: rows.length,
    relocatedCwd: last("relocated")?.relocatedCwd ?? null,
    worktree: last("worktree-state")?.worktreeSession?.worktreePath ?? null,
    cwd: rows.filter((row) => row.cwd).at(-1)?.cwd ?? null,
  };
}

if (args.includes("--real-claude")) await realClaude();
else await synthetic();

async function synthetic() {
  const root = mkdtempSync(join(tmpdir(), "ya-claude-relocation-"));
  const repo = scratchRepo(root);
  const worktree = join(repo, ".claude/worktrees/wt");
  git(repo, "worktree", "add", "-q", worktree, "-b", "wt");
  const claudeHome = store === "home" ? join(root, "home") : undefined;
  const claudeRoot = claudeHome
    ? join(claudeHome, ".claude")
    : join(root, "claude");
  const projects = join(claudeRoot, "projects");
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  // A fresh install retains only provider families that have run; seed the
  // Claude family so the retained catalogue behaves like an established one.
  writeFileSync(
    join(dataDir, "install.json"),
    JSON.stringify({
      version: 2,
      installId: randomUUID(),
      createdAt: new Date().toISOString(),
      catalogFamilies: ["claude"],
      catalogMetadataMigrationComplete: true,
    }),
  );
  const sid = randomUUID();
  const projectId = (path) => Buffer.from(path).toString("base64url");
  const fileFor = (cwd) => join(projects, folderName(cwd), `${sid}.jsonl`);
  let parent = null;
  const append = (file, rows) =>
    appendFileSync(
      file,
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
  const message = (type, cwd, text) => {
    const uuid = randomUUID();
    const row = {
      parentUuid: parent,
      isSidechain: false,
      type,
      uuid,
      timestamp: new Date().toISOString(),
      userType: "external",
      entrypoint: "sdk-ts",
      cwd,
      sessionId: sid,
      version: "2.1.332",
      gitBranch: "main",
      message:
        type === "user"
          ? { role: "user", content: text }
          : {
              id: `msg_${uuid.slice(0, 8)}`,
              type: "message",
              role: "assistant",
              model: "claude-haiku-5-5",
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
            },
    };
    parent = uuid;
    return row;
  };
  const turn = (cwd, n) =>
    append(fileFor(cwd), [
      message("user", cwd, `synthetic prompt ${n}`),
      message("assistant", cwd, `synthetic answer ${n}`),
    ]);
  // Claude renames the file into the destination folder, then re-appends its
  // session metadata block (shape copied from a real 2.1.332 transcript).
  const relocate = (from, to, worktreeSession) => {
    mkdirSync(dirname(fileFor(to)), { recursive: true });
    renameSync(fileFor(from), fileFor(to));
    append(fileFor(to), [
      { type: "custom-title", customTitle: "Relocation probe", sessionId: sid },
      { type: "relocated", relocatedCwd: to, sessionId: sid },
      { type: "worktree-state", worktreeSession, sessionId: sid },
    ]);
  };

  const env = {
    ...process.env,
    AUTH_DISABLED: "true",
    ENABLED_PROVIDERS: "claude",
    VOICE_INPUT: "false",
    // A resume that passes YA's checks starts a real Claude child; keep it
    // away from any account or model API.
    ANTHROPIC_API_KEY: "probe-invalid",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  };
  delete env.CLAUDE_CONFIG_DIR;
  if (claudeHome) env.HOME = claudeHome;
  else env.CLAUDE_CONFIG_DIR = claudeRoot;
  let port;
  const instance = (command) => {
    const result = spawnSync(
      process.execPath,
      [
        join(repoRoot, "scripts/ya-instance.mjs"),
        command,
        "--data-dir",
        dataDir,
      ],
      { cwd: repoRoot, env, encoding: "utf8" },
    );
    if (result.status !== 0)
      throw new Error(`ya:instance ${command}: ${result.stderr}`);
    port = result.stdout.match(/127\.0\.0\.1:(\d+)/)?.[1] ?? port;
  };
  const api = async (path, init) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      ...init,
      headers: { "X-Yep-Anywhere": "true", "Content-Type": "application/json" },
    });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: text };
    }
  };
  // Binding/metadata edits stand in for the operator repair; the server must
  // be stopped because it caches bindings.
  const editDatabase = (sql, ...params) => {
    instance("stop");
    const db = new DatabaseSync(join(dataDir, "discovery.sqlite"));
    db.prepare(sql).run(...params);
    db.close();
    instance("start");
  };
  const short = (path) =>
    path
      ?.replace(`${projects}/`, "")
      .replace(`${repo}/`, "<repo>/")
      .replace(repo, "<repo>");
  const observe = async (label, resumeFrom) => {
    await new Promise((done) => setTimeout(done, 4000));
    const inbox = (await api("/inbox?summaryMode=retained")).body;
    const sessions = (await api("/sessions")).body;
    const listed = (sessions.sessions ?? []).some((s) => s.id === sid);
    const db = new DatabaseSync(join(dataDir, "discovery.sqlite"), {
      readOnly: true,
      timeout: 10_000,
    });
    const binding = db
      .prepare("select native_scope from session_identities where session_id=?")
      .get(sid);
    const working = db
      .prepare(
        "select working_project_id from session_metadata where session_id=?",
      )
      .get(sid);
    db.close();
    const place = [repo, worktree].find((cwd) => existsSync(fileFor(cwd)));
    console.log(`\n${label}`);
    console.log(`  file in folder of:   ${short(place)}`);
    console.log(`  YA binding folder:   ${short(binding?.native_scope)}`);
    if (working?.working_project_id)
      console.log(
        `  YA working project:  ${short(Buffer.from(working.working_project_id, "base64url").toString())}`,
      );
    console.log(
      `  listed: ${listed}; inbox complete: ${inbox.catalog?.complete}` +
        (inbox.catalog?.refreshError
          ? `; banner: "${inbox.catalog.refreshError}"`
          : ""),
    );
    if (resumeFrom) {
      const answer = await api(
        `/projects/${projectId(resumeFrom)}/sessions/${sid}/resume`,
        { method: "POST", body: JSON.stringify({ message: "probe" }) },
      );
      const detail =
        typeof answer.body === "object"
          ? (answer.body.error ?? answer.body.message ?? answer.body.code)
          : answer.body;
      console.log(
        `  resume from ${short(resumeFrom)}: HTTP ${answer.status} ${JSON.stringify(detail ?? answer.body).slice(0, 160)}`,
      );
      if (answer.status < 300)
        console.log("  (resume accepted: a Claude child may have started)");
    }
  };

  console.log(`store mode: ${store}; scratch root: ${root}`);
  mkdirSync(dirname(fileFor(repo)), { recursive: true });
  turn(repo, 1);
  instance("start");
  try {
    await observe("1. session works in the main checkout");
    relocate(repo, worktree, {
      originalCwd: repo,
      worktreePath: worktree,
      worktreeName: "wt",
    });
    turn(worktree, 2);
    await observe("2. Claude enters the worktree (file renamed)");
    relocate(worktree, repo, null);
    turn(repo, 3);
    await observe("3. Claude leaves the worktree, no repair");
    relocate(repo, worktree, {
      originalCwd: repo,
      worktreePath: worktree,
      worktreeName: "wt",
    });
    turn(worktree, 4);
    editDatabase(
      "update session_identities set native_scope=? where session_id=?",
      join(projects, folderName(worktree)),
      sid,
    );
    await observe(
      "4. enters again; operator rebinds YA to the worktree folder",
      repo,
    );
    // The incident's successful resume ran with the worktree as working
    // project; that resume is what recorded working_project_id.
    editDatabase(
      `insert into session_metadata (session_id, provider, working_project_id, extra)
       values (?, 'claude', ?, '{}') on conflict(session_id)
       do update set working_project_id=excluded.working_project_id`,
      sid,
      projectId(worktree),
    );
    relocate(worktree, repo, null);
    turn(repo, 5);
    git(repo, "worktree", "remove", "-f", "-f", worktree);
    await observe(
      "5. resumed in the worktree, leaves it, worktree deleted",
      repo,
    );
  } finally {
    instance("stop");
  }
  console.log(`\nscratch root left for inspection: ${root}`);
}

async function realClaude() {
  const pkg = `claude-agent-sdk-${process.platform}-${process.arch}`;
  const pnpmDir = join(repoRoot, "node_modules/.pnpm");
  const entry = readdirSync(pnpmDir).find((name) =>
    name.startsWith(`@anthropic-ai+${pkg}@`),
  );
  if (!entry) throw new Error(`bundled ${pkg} not installed`);
  const claude = join(
    pnpmDir,
    entry,
    "node_modules/@anthropic-ai",
    pkg,
    "claude",
  );
  const projects = join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    "projects",
  );
  const run = (cwd, ...claudeArgs) => {
    const result = spawnSync(
      claude,
      [
        "-p",
        "--model",
        "haiku",
        "--permission-mode",
        "bypassPermissions",
        ...claudeArgs,
      ],
      { cwd, encoding: "utf8", timeout: 300_000 },
    );
    return `${result.stdout}${result.stderr}`.trim().split("\n").slice(-2);
  };
  const roots = [];
  const scenario = (name) => {
    const root = mkdtempSync(join(tmpdir(), `claude-relocation-${name}-`));
    roots.push(root);
    const repo = scratchRepo(root);
    const worktree = join(repo, ".claude/worktrees/wt");
    const sid = randomUUID();
    const fileFor = (cwd) => join(projects, folderName(cwd), `${sid}.jsonl`);
    const report = (label) => {
      const where = [repo, worktree].filter((cwd) => existsSync(fileFor(cwd)));
      console.log(`  ${label}`);
      for (const cwd of where)
        console.log(
          `    ${cwd === repo ? "main folder" : "worktree folder"}: ${JSON.stringify(transcriptFacts(fileFor(cwd)))}`,
        );
    };
    const enter = () =>
      run(
        repo,
        "--session-id",
        sid,
        "Use the EnterWorktree tool to create and enter a new worktree named wt. Then run pwd with Bash and reply with only its output.",
      );
    const resume = () =>
      run(
        repo,
        "--resume",
        sid,
        "Run pwd with Bash. Reply with its output and how many earlier user prompts you can see.",
      );
    return { repo, worktree, fileFor, report, enter, resume };
  };
  try {
    console.log("A. enter a worktree, then resume from the main checkout");
    const a = scenario("kept");
    console.log(`    claude: ${a.enter().join(" | ")}`);
    a.report("after EnterWorktree");
    console.log(`    claude: ${a.resume().join(" | ")}`);
    a.report("after resume from the main checkout");

    console.log("B. enter a worktree, delete it outside Claude, resume");
    const b = scenario("deleted");
    b.enter();
    git(b.repo, "worktree", "remove", "-f", "-f", b.worktree);
    console.log(`    claude: ${b.resume().join(" | ")}`);
    b.report("after resume with the worktree gone");

    console.log("C. a stale same-id copy in the main folder, then resume");
    const c = scenario("stale");
    c.enter();
    const full = readFileSync(c.fileFor(c.worktree), "utf8").split("\n");
    mkdirSync(dirname(c.fileFor(c.repo)), { recursive: true });
    writeFileSync(c.fileFor(c.repo), `${full.slice(0, 6).join("\n")}\n`);
    c.report("before resume");
    console.log(`    claude: ${c.resume().join(" | ")}`);
    c.report("after resume from the main checkout");
  } finally {
    for (const root of roots) {
      for (const cwd of [
        join(root, "repo"),
        join(root, "repo/.claude/worktrees/wt"),
      ])
        rmSync(join(projects, folderName(cwd)), {
          recursive: true,
          force: true,
        });
      rmSync(root, { recursive: true, force: true });
    }
  }
}
