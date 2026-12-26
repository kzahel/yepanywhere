/**
 * Writers for the native history stores the nightly profile seeds, in the
 * shape each provider's CLI leaves on disk. They import no YA module: the
 * measured server must recognise the files on its own.
 *
 * A session is written as a script of neutral steps (prompt, reply, compact),
 * so all seven providers hold the same conversation in their own format.
 */
import {
  appendFile,
  copyFile,
  mkdir,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export const TIER1_PROVIDERS = ["claude", "codex", "antigravity", "pi"];
export const TIER2_PROVIDERS = ["copilot", "opencode", "grok"];
export const LAYER2_PROVIDERS = [...TIER1_PROVIDERS, ...TIER2_PROVIDERS];

const ID_PREFIX = {
  claude: "c1a0de00",
  codex: "c0de0000",
  antigravity: "a9000000",
  pi: "31415900",
  copilot: "c0910700",
  opencode: "0c0de000",
  grok: "960c0000",
};

/** A stable native id; `n` is unique within one provider's store. */
export function nativeSessionId(provider, n) {
  if (!ID_PREFIX[provider]) throw new Error(`Unknown provider ${provider}`);
  const id = `${ID_PREFIX[provider]}-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return provider === "opencode" ? `ses_${id.replaceAll("-", "")}` : id;
}

/** Where each store lives below a private home, and the server's settings. */
export function nativeStoreLayout(home) {
  const antigravity = path.join(home, ".gemini", "antigravity-cli");
  return {
    claude: path.join(home, ".claude", "projects"),
    codex: path.join(home, ".codex", "sessions"),
    codexState: path.join(home, ".codex", "state_5.sqlite"),
    antigravity: path.join(antigravity, "conversations"),
    antigravityBrain: path.join(antigravity, "brain"),
    antigravitySummaries: path.join(antigravity, "conversation_summaries.db"),
    pi: path.join(home, ".pi", "agent", "sessions"),
    copilot: path.join(home, ".copilot", "session-state"),
    opencode: path.join(home, ".local", "share", "opencode"),
    opencodeDatabase: path.join(
      home,
      ".local",
      "share",
      "opencode",
      "opencode.db",
    ),
    grok: path.join(home, ".grok", "sessions"),
  };
}

const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const iso = (ms) => new Date(ms).toISOString();
/** `agy` records its times as SQLite text with an offset. */
const agyTime = (ms) => `${iso(ms).slice(0, 19).replace("T", " ")}+00:00`;

function claudeCodec({ id, projectPath }) {
  let seq = 0;
  let tip = null;
  const row = (type, at, fields, parentUuid = tip) => {
    const uuid = `${id.slice(0, 8)}-${String(++seq).padStart(4, "0").slice(-4)}-4000-9000-${String(seq).padStart(12, "0")}`;
    tip = uuid;
    return {
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd: projectPath,
      sessionId: id,
      version: "2.1.318",
      gitBranch: "main",
      type,
      ...fields,
      uuid,
      timestamp: iso(at),
    };
  };
  return {
    prompt: (text, at) => [
      row("user", at, { message: { role: "user", content: text } }),
    ],
    reply: (text, at) => [
      row("assistant", at, {
        requestId: `req_${seq}`,
        message: {
          id: `msg_${id.slice(-6)}_${seq}`,
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      }),
    ],
    compact: (at) => {
      const logicalParentUuid = tip;
      return [
        row(
          "system",
          at,
          {
            subtype: "compact_boundary",
            content: "Conversation compacted",
            level: "info",
            logicalParentUuid,
            compactMetadata: { trigger: "auto", preTokens: 180000 },
          },
          null,
        ),
      ];
    },
  };
}

function codexCodec({ id, projectPath }) {
  let seq = 0;
  const row = (type, at, payload) => ({ timestamp: iso(at), type, payload });
  return {
    head: (at) => [
      row("session_meta", at, {
        id,
        timestamp: iso(at),
        cwd: projectPath,
        originator: "codex_cli_rs",
        cli_version: "0.167.0",
        source: "cli",
        model_provider: "openai",
      }),
    ],
    prompt: (text, at) => [
      row("event_msg", at, { type: "user_message", message: text }),
    ],
    reply: (text, at) => [
      row("response_item", at, {
        type: "message",
        role: "assistant",
        id: `msg_${id.slice(-6)}_${++seq}`,
        content: [{ type: "output_text", text }],
      }),
    ],
    compact: (at) => [row("compacted", at, { message: "Summary" })],
  };
}

function antigravityCodec() {
  let step = 0;
  // In agy's key order, which the reader's record heads rely on.
  const row = (source, type, content, at) => ({
    step_index: step++,
    source,
    type,
    status: "DONE",
    created_at: iso(at).replace(".000Z", "Z"),
    content,
  });
  return {
    prompt: (text, at) => [
      row(
        "USER_EXPLICIT",
        "USER_INPUT",
        `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
        at,
      ),
    ],
    reply: (text, at) => [row("MODEL", "PLANNER_RESPONSE", text, at)],
    compact: (at) => [row("SYSTEM", "CHECKPOINT", "Summary", at)],
  };
}

function piCodec({ id, projectPath }) {
  let seq = 0;
  let parentId = null;
  const row = (type, at, fields) => {
    const rowId = `row-${seq++}`;
    const value = { type, id: rowId, parentId, timestamp: iso(at), ...fields };
    parentId = rowId;
    return value;
  };
  return {
    head: (at) => [
      { type: "session", id, version: 3, cwd: projectPath, timestamp: iso(at) },
      row("model_change", at, { provider: "local", modelId: "fixture" }),
    ],
    prompt: (text, at) => [
      row("message", at, { message: { role: "user", content: text } }),
    ],
    reply: (text, at) => [
      row("message", at, {
        message: {
          role: "assistant",
          provider: "local",
          model: "fixture",
          content: [{ type: "text", text }],
          usage: { input: 100, output: 20, totalTokens: 120 },
        },
      }),
    ],
    compact: (at) => [
      row("compaction", at, {
        summary: "Summary",
        firstKeptEntryId: parentId,
        tokensBefore: 1000,
      }),
    ],
  };
}

function copilotCodec({ id, projectPath }) {
  let seq = 0;
  const row = (type, at, data) => ({
    type,
    id: `event-${seq++}`,
    timestamp: iso(at),
    data,
  });
  return {
    head: (at) => [
      row("session.start", at, {
        sessionId: id,
        startTime: iso(at),
        selectedModel: "gpt-5.5",
        context: { cwd: projectPath },
      }),
    ],
    prompt: (text, at) => [row("user.message", at, { content: text })],
    reply: (text, at) => [
      row("assistant.message", at, { messageId: `m-${seq}`, content: text }),
    ],
    compact: () => [],
  };
}

function grokCodec() {
  let seq = 0;
  const row = (sessionUpdate, text, at) => ({
    timestamp: Math.floor(at / 1000) + seq++ / 1000,
    params: { update: { sessionUpdate, content: { type: "text", text } } },
  });
  return {
    prompt: (text, at) => [row("user_message_chunk", text, at)],
    reply: (text, at) => [row("agent_message_chunk", text, at)],
    compact: () => [],
  };
}

const LINE_CODECS = {
  claude: claudeCodec,
  codex: codexCodec,
  antigravity: antigravityCodec,
  pi: piCodec,
  copilot: copilotCodec,
  grok: grokCodec,
};

/** The transcript a line-oriented provider appends to for one session. */
export function transcriptPath(
  layout,
  { provider, id, projectPath, createdAt },
) {
  const stamp = iso(createdAt);
  switch (provider) {
    case "claude":
      return path.join(
        layout.claude,
        projectPath.replace(/[^a-zA-Z0-9]/g, "-"),
        `${id}.jsonl`,
      );
    case "codex":
      return path.join(
        layout.codex,
        ...stamp.slice(0, 10).split("-"),
        `rollout-${stamp.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`,
      );
    case "antigravity":
      return path.join(
        layout.antigravityBrain,
        id,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      );
    case "pi":
      return path.join(
        layout.pi,
        `--${projectPath.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
        `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`,
      );
    case "copilot":
      return path.join(layout.copilot, id, "events.jsonl");
    case "grok":
      return path.join(
        layout.grok,
        encodeURIComponent(projectPath),
        id,
        "updates.jsonl",
      );
    default:
      throw new Error(`${provider} keeps no per-session transcript`);
  }
}

/** The databases three providers keep beside (or instead of) their files. */
class NativeIndexes {
  constructor(layout) {
    this.layout = layout;
    this.codex = new DatabaseSync(layout.codexState);
    this.codex.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_at_ms INTEGER, cwd TEXT NOT NULL, title TEXT NOT NULL);
      CREATE INDEX idx_threads_updated_at ON threads(updated_at DESC, id DESC);
      CREATE TABLE thread_spawn_edges(parent_thread_id TEXT NOT NULL, child_thread_id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE INDEX idx_thread_spawn_edges_parent_status ON thread_spawn_edges(parent_thread_id, status);`);
    this.upsertThread = this.codex.prepare(
      `INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, updated_at_ms = excluded.updated_at_ms`,
    );
    this.summaries = new DatabaseSync(layout.antigravitySummaries);
    this.summaries.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', workspace_uris TEXT NOT NULL, step_count INTEGER, last_user_input_time TEXT, last_modified_time TEXT)`);
    this.upsertSummary = this.summaries.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET title = excluded.title, step_count = excluded.step_count, last_modified_time = excluded.last_modified_time`,
    );
    this.opencode = new DatabaseSync(layout.opencodeDatabase);
    this.opencode.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, directory TEXT, title TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE INDEX session_parent_idx ON session(parent_id);
      CREATE INDEX session_project_idx ON session(project_id);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL);
      CREATE INDEX message_session_idx ON message(session_id);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL);
      CREATE INDEX part_session_idx ON part(session_id);
      CREATE INDEX part_message_idx ON part(message_id);`);
    this.insertProject = this.opencode.prepare(
      "INSERT OR IGNORE INTO project VALUES (?, ?, ?, ?)",
    );
    this.upsertSession = this.opencode.prepare(
      `INSERT INTO session VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET time_updated = excluded.time_updated`,
    );
    this.insertMessage = this.opencode.prepare(
      "INSERT INTO message VALUES (?, ?, ?, ?, ?)",
    );
    this.insertPart = this.opencode.prepare(
      "INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.databases = [this.codex, this.summaries, this.opencode];
  }

  bulk(operation) {
    for (const database of this.databases) database.exec("BEGIN");
    return operation().finally(() => {
      for (const database of this.databases) database.exec("COMMIT");
    });
  }

  close() {
    for (const database of this.databases) database.close();
  }
}

/** Written after a marker: a row's text runs straight on into its clock. */
export const AFTER_MARKER = "arrived";

/** A prompt and `replies` replies to it, the last of which says `marker`. */
export function turnSteps(marker, replies) {
  return [
    { type: "prompt", text: "Next question" },
    ...Array.from({ length: replies - 1 }, (_, index) => ({
      type: "reply",
      text: `Working on it, part ${index + 1}`,
    })),
    { type: "reply", marker, text: `${marker} ${AFTER_MARKER}` },
  ];
}

/** One seeded session; the harness appends to it as its provider's CLI would. */
class NativeSession {
  constructor(stores, spec) {
    Object.assign(this, spec);
    this.stores = stores;
    this.marker = null;
    this.steps = 0;
    this.file =
      spec.provider === "opencode"
        ? stores.layout.opencodeDatabase
        : transcriptPath(stores.layout, spec);
    this.codec = LINE_CODECS[spec.provider]?.(spec);
  }

  encode(step, at) {
    this.steps += 1;
    if (step.type === "reply") this.marker = step.marker ?? this.marker;
    if (step.type === "compact") return this.codec?.compact(at) ?? [];
    return this.codec?.[step.type](step.text, at) ?? [];
  }

  writeOpenCode(step, at) {
    if (step.type === "compact") return;
    const { insertMessage, insertPart } = this.stores.indexes;
    const suffix = `${this.id.slice(-12)}_${String(this.steps).padStart(8, "0")}`;
    const role = step.type === "prompt" ? "user" : "assistant";
    if (role === "assistant") this.marker = step.marker ?? this.marker;
    this.steps += 1;
    const data =
      role === "user"
        ? { role, time: { created: at } }
        : {
            role,
            modelID: "fixture",
            providerID: "local",
            time: { created: at, completed: at },
            tokens: { input: 100, output: 20, cache: { read: 0 } },
          };
    insertMessage.run(`msg_${suffix}`, this.id, at, at, JSON.stringify(data));
    insertPart.run(
      `prt_${suffix}`,
      `msg_${suffix}`,
      this.id,
      at,
      at,
      JSON.stringify({ type: "text", text: step.text }),
    );
  }

  /** Whatever the provider records about the session outside its transcript. */
  async index(at) {
    const { indexes, layout } = this.stores;
    if (this.provider === "codex")
      indexes.upsertThread.run(
        this.id,
        this.file,
        Math.floor(at / 1000),
        at,
        this.projectPath,
        this.title,
      );
    if (this.provider === "antigravity")
      indexes.upsertSummary.run(
        this.id,
        this.title,
        JSON.stringify([pathToFileURL(this.projectPath).href]),
        this.steps,
        agyTime(this.createdAt),
        agyTime(at),
      );
    if (this.provider === "opencode") {
      const project = `project-${this.projectIndex}`;
      indexes.insertProject.run(
        project,
        this.projectPath,
        this.createdAt,
        this.createdAt,
      );
      indexes.upsertSession.run(
        this.id,
        project,
        this.projectPath,
        this.title,
        JSON.stringify({ id: "fixture", providerID: "local" }),
        this.createdAt,
        at,
      );
    }
    if (this.provider === "grok") {
      const summary = path.join(path.dirname(this.file), "summary.json");
      await writeFile(
        summary,
        JSON.stringify({
          info: { id: this.id, cwd: this.projectPath },
          created_at: iso(this.createdAt),
          updated_at: iso(at),
          generated_title: this.title,
          num_messages: this.steps,
          current_model_id: "grok-4.5",
        }),
      );
      await utimes(summary, at / 1000, at / 1000);
    }
    if (this.provider === "antigravity" && !this.hasDatabase) {
      this.hasDatabase = true;
      const database = path.join(layout.antigravity, `${this.id}.db`);
      await copyFile(this.stores.conversationTemplate, database);
      await utimes(database, at / 1000, at / 1000);
    }
  }

  /** Write the whole session, then date it as last touched at `updatedAt`. */
  async create(steps) {
    let at = this.createdAt;
    let bytes = 0;
    if (this.provider === "opencode") {
      for (const step of steps) {
        at += 1000;
        this.writeOpenCode(step, at);
      }
    } else {
      await mkdir(path.dirname(this.file), { recursive: true });
      let chunk = [jsonl(this.codec.head?.(at) ?? [])];
      let chunkBytes = 0;
      const flush = async () => {
        const text = chunk.join("");
        chunk = [];
        chunkBytes = 0;
        bytes += Buffer.byteLength(text);
        await appendFile(this.file, text);
      };
      for (const step of steps) {
        at += 1000;
        const text = jsonl(this.encode(step, at));
        chunk.push(text);
        chunkBytes += text.length;
        if (chunkBytes > 4 * 1024 * 1024) await flush();
      }
      await flush();
      await utimes(this.file, this.updatedAt / 1000, this.updatedAt / 1000);
    }
    this.bytes = bytes;
    await this.index(this.updatedAt);
    return this;
  }

  /** Each message that `appendReply(marker)` adds, as a client reads it. */
  replyMessages(marker) {
    const reply = { role: "assistant", text: marker };
    // Grok writes chunks: without a prompt between them, two replies are one.
    return this.provider === "grok"
      ? [{ role: "user", text: "Continue" }, reply]
      : [reply];
  }

  /** Append one reply now, transcript first as the CLIs do. */
  async appendReply(marker, text = "", at = Date.now()) {
    const step = { type: "reply", marker, text: `${marker} ${text}`.trim() };
    if (this.provider === "opencode") {
      this.writeOpenCode(step, at);
    } else {
      const prompts = this.replyMessages(marker).slice(0, -1);
      const steps = [
        ...prompts.map(({ text }) => ({ type: "prompt", text })),
        step,
      ];
      const rows = steps.flatMap((next) => this.encode(next, at));
      await appendFile(this.file, jsonl(rows));
    }
    await this.index(at);
    return marker;
  }

  /** Append whole turns in one write, begun at `at`, to a file transcript. */
  async appendTurns(markers, replies, at) {
    const steps = markers.flatMap((marker) => turnSteps(marker, replies));
    await appendFile(
      this.file,
      jsonl(steps.flatMap((step) => this.encode(step, at))),
    );
    await this.index(Date.now());
  }
}

/** Open every store below `home` for writing; `close` when the run ends. */
export async function openNativeStores(home) {
  const layout = nativeStoreLayout(home);
  const directories = [
    layout.claude,
    layout.codex,
    layout.antigravity,
    layout.antigravityBrain,
    layout.pi,
    layout.copilot,
    path.join(layout.opencode, "storage"),
    layout.grok,
  ];
  for (const directory of directories)
    await mkdir(directory, { recursive: true });
  const conversationTemplate = path.join(home, "conversation-template.db");
  const template = new DatabaseSync(conversationTemplate);
  template.exec(
    "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB)",
  );
  template.close();
  const indexes = new NativeIndexes(layout);
  return {
    layout,
    indexes,
    conversationTemplate,
    session(spec) {
      return new NativeSession(this, spec);
    },
    bulk: (operation) => indexes.bulk(operation),
    close: () => indexes.close(),
  };
}

/** The settings that point a measured server at these stores and no others. */
export function nativeStoreEnvironment(home) {
  const layout = nativeStoreLayout(home);
  return {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CLAUDE_SESSIONS_DIR: layout.claude,
    CODEX_HOME: path.join(home, ".codex"),
    CODEX_SESSIONS_DIR: layout.codex,
    COPILOT_SESSIONS_DIR: layout.copilot,
    GROK_HOME: path.join(home, ".grok"),
    GROK_SESSIONS_DIR: layout.grok,
    PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
    PI_SESSIONS_DIR: layout.pi,
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
  };
}
