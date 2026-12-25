import { createHash } from "node:crypto";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import {
  PROJECT_BOSS_JOINED_TEXT,
  PROJECT_BOSS_NEWS_TEXT,
  PROJECT_BOSS_START_TEXT,
  type ProviderName,
  stripIdeMetadata,
} from "@yep-anywhere/shared";
import { stripAgentApiBootstrapPrefix } from "@yep-anywhere/shared/agent-api-bootstrap";
import { stripMachineControlPrompt } from "@yep-anywhere/shared/machine-control-instructions";
import {
  formatCommandTurn,
  parseCommandTurn,
  parseLocalCommandStdout,
} from "@yep-anywhere/shared/transcript/commandTurn";
import { isRealUserTurn } from "@yep-anywhere/shared/transcript/messageProjection";
import { isTaskNotificationMessage } from "@yep-anywhere/shared/transcript/parseTaskNotification";
import { BoundedAdmission } from "../lib/boundedAdmission.js";
import { getLogger } from "../logging/logger.js";
import type {
  ConversationRow,
  ConversationRowBatch,
  ConversationRowQuery,
} from "../sessions/conversation-rows.js";
import { providerCatalogFamily } from "../sessions/provider-catalog-family.js";
import { publishStagedFile } from "../utils/writeFileAtomically.js";

/**
 * A readable copy of a saved conversation as a file: what the user and the
 * agent said in full, one line for the tools between, and each item's line in
 * the native transcript. An agent on this host opens or searches it instead of
 * the transcript. It is derived, so it can be deleted and is then made again.
 * Contract: topics/http-api-v0.md#session-scope.
 */

/** What YA puts before a queued message: its age, or when it was sent. */
const SENT_STAMP =
  /(^|\n-{8}\n\n)(?:\((?:\d+s (?:ago|later)|had seen: ")[^\n]*\)\n\n|\[sent [^\]\n]+\]\n\n)+/g;
const SENT_STAMP_AFTER = /\n\n\[sent [^\]\n]+\](?=\s*(?:\n-{8}\n|$))/g;

/** The user's own words, or undefined for a row the harness or YA wrote. */
function authoredText(saved: string): string | undefined {
  const text = saved.replace(SENT_STAMP_AFTER, "");
  const command = parseCommandTurn(text);
  if (command) return formatCommandTurn(command);
  const message = { type: "user", content: text };
  if (
    !isRealUserTurn(message) ||
    isTaskNotificationMessage(message) ||
    parseLocalCommandStdout(text) !== null ||
    /^<bash-std(?:out|err)>/.test(text) ||
    /^\[Request interrupted by user[^\]]*\]$/.test(text.trim())
  )
    return undefined;
  const typed = stripIdeMetadata(
    stripMachineControlPrompt(stripAgentApiBootstrapPrefix(text)),
  )
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(SENT_STAMP, "$1")
    .replace(/^<bash-input>([\s\S]*)<\/bash-input>$/, "! $1")
    .trim();
  // Sent by YA, not typed.
  return typed &&
    typed !== PROJECT_BOSS_START_TEXT &&
    typed !== PROJECT_BOSS_JOINED_TEXT &&
    typed !== PROJECT_BOSS_NEWS_TEXT
    ? typed
    : undefined;
}

interface UserExcerpt {
  createdAt: string | null;
  text: string;
  truncated: boolean;
}
const EXCERPT_CHARS = 2_000;

export interface ConversationFileState {
  path: string;
  bytes: number;
  /** When it was last brought up to date; null before the first time. */
  updatedAt: string | null;
  firstUserMessage: UserExcerpt | null;
  latestUserMessage: UserExcerpt | null;
  /** All finished records are in the file, and none is being written. */
  complete: boolean;
  skippedRecords: boolean;
}

type Tools = { from: number; to: number; counts: Map<string, number> };
type Senders = ReadonlyMap<string, string> | undefined;

const when = (timestamp?: string) =>
  timestamp ? ` ${timestamp.replace(/\.\d+Z$/, "Z")}` : "";

function toolLine({ from, to, counts }: Tools): string {
  const listed = [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([name, count]) => `${count} ${name}`)
    .join(", ");
  return `\n--- tools L${from}${to > from ? `-L${to}` : ""}: ${listed}\n`;
}

const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;

/** One session's file, continued from what the transcript has gained. */
class ConversationFile {
  private cursor: string | undefined;
  /** False while a new copy is made; the reader still has the one before. */
  private whole = false;
  private modifiedMs = 0;
  /** Bytes that will not change; the tools still running follow them. */
  private settled = 0;
  private bytes = 0;
  private tools: Tools | undefined;
  private segment = 0;
  private last: ConversationRow["kind"] | undefined;
  private lastUserId: string | undefined;
  private first: UserExcerpt | null = null;
  private latest: UserExcerpt | null = null;
  private skipped = false;
  private complete = false;

  constructor(
    readonly path: string,
    private readonly title: string,
  ) {}

  /** Someone else changed or removed the file. */
  async isStale(): Promise<boolean> {
    // Not through a link, which could lead the next write to another file.
    const stats = await lstat(this.path).catch(() => undefined);
    return (
      !stats?.isFile() ||
      stats.size !== this.bytes ||
      stats.mtimeMs !== this.modifiedMs
    );
  }

  state(): ConversationFileState | undefined {
    if (!this.whole) return undefined;
    return {
      path: this.path,
      bytes: this.bytes,
      updatedAt: new Date(this.modifiedMs).toISOString(),
      firstUserMessage: this.first,
      latestUserMessage: this.latest,
      complete: this.complete,
      skippedRecords: this.skipped,
    };
  }

  /**
   * Reads on to the transcript's end. A new copy is made beside the old one and
   * then takes its place, so a reader never meets half of one. After an error
   * this object no longer matches the file.
   */
  async advance(
    read: (query: ConversationRowQuery) => Promise<ConversationRowBatch>,
    senders: Senders,
  ): Promise<void> {
    const part = `${this.path}${PART}`;
    let file: FileHandle | undefined;
    let batch: ConversationRowBatch;
    this.complete = false;
    try {
      do {
        batch = await read({
          cursor: this.cursor,
          signal: AbortSignal.timeout(READ_LIMIT_MS),
        });
        if (this.cursor === undefined || batch.restarted) {
          await file?.close();
          file = undefined;
          this.whole = false;
          await rm(part, { force: true });
          file = await open(part, "wx", 0o600);
          this.reset();
        }
        file ??= await open(this.path, "r+");
        await this.write(file, batch, senders);
      } while (!batch.done);
      // The time says when it was last asked for, which keeps it.
      const now = new Date();
      await file.utimes(now, now);
      this.modifiedMs = (await file.stat()).mtimeMs;
    } finally {
      await file?.close();
    }
    if (!this.whole) await publishStagedFile(part, this.path);
    this.whole = true;
    this.complete = !batch.unfinished;
  }

  private reset() {
    this.settled = this.bytes = this.segment = 0;
    this.tools = this.last = this.lastUserId = undefined;
    this.first = this.latest = null;
  }

  private async write(
    file: FileHandle,
    batch: ConversationRowBatch,
    senders: Senders,
  ) {
    const parts: string[] = [];
    if (!this.settled) parts.push(this.header(batch.paths));
    for (const row of batch.rows) parts.push(this.entry(row, batch, senders));
    const settled = Buffer.from(parts.join(""));
    const text = this.tools
      ? Buffer.concat([settled, Buffer.from(toolLine(this.tools))])
      : settled;
    for (let at = 0; at < text.length; )
      at += (await file.write(text, at, text.length - at, this.settled + at))
        .bytesWritten;
    const bytes = this.settled + text.length;
    if (bytes < this.bytes) await file.truncate(bytes);
    this.settled += settled.length;
    this.bytes = bytes;
    this.cursor = batch.cursor;
    this.skipped = batch.skipped;
  }

  private header(paths: readonly string[]): string {
    const own = quoted(paths.at(-1) ?? "");
    return `${this.title}: what the user and the agent said, in order. Copied by Yep Anywhere from the transcript, which has everything:
${TRANSCRIPT_LABEL}${paths.at(-1)}
L120 below is its line 120: sed -n 120p ${own}
Text the harness added is left out. Messages the user rewound can still appear.
${paths.length > 1 ? `\n>>> lines of ${paths[0]}, which this session continues\n` : ""}`;
  }

  private entry(
    row: ConversationRow,
    batch: ConversationRowBatch,
    senders: Senders,
  ): string {
    if (row.kind === "tool" && row.segment === this.segment) {
      this.last = row.kind;
      this.tools ??= { from: row.line, to: row.line, counts: new Map() };
      const { counts } = this.tools;
      this.tools.to = row.line;
      counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
      return "";
    }
    const text = this.item(row, senders);
    // Nothing of a dropped row shows, so the tools around it stay together.
    if (text === undefined && row.segment === this.segment) return "";
    const before = this.tools ? toolLine(this.tools) : "";
    this.tools = undefined;
    if (row.segment === this.segment) return `${before}${text}`;
    this.segment = row.segment;
    const moved = `${before}\n>>> lines of ${batch.paths[row.segment]}\n`;
    return row.kind === "tool"
      ? moved + this.entry(row, batch, senders)
      : moved + (text ?? "");
  }

  private item(row: ConversationRow, senders: Senders): string | undefined {
    if (row.kind === "tool") return undefined;
    const place = `${when(row.timestamp)} L${row.line} ===\n`;
    if (row.kind === "compaction") {
      // Codex can record one compaction twice.
      if (this.last === "compaction" && !row.summary) return undefined;
      this.last = row.kind;
      return `\n=== Compacted${place}${row.summary ?? "(no readable summary was saved)"}\n`;
    }
    if (row.role === "assistant") {
      this.last = row.kind;
      return `\n=== Agent${place}${row.text.trim()}\n`;
    }
    const typed = authoredText(row.text);
    // Pi saves a prompt again when it retries with another effort.
    if (!typed || row.id === this.lastUserId) return undefined;
    this.last = row.kind;
    this.lastUserId = row.id;
    const sender = senders?.get(row.id);
    if (!sender) {
      this.latest = {
        createdAt: row.timestamp ?? null,
        text: typed.slice(0, EXCERPT_CHARS),
        truncated: typed.length > EXCERPT_CHARS,
      };
      this.first ??= this.latest;
    }
    return `\n=== ${sender ? `Session ${sender}` : "User"}${place}${typed}\n`;
  }
}

const TRANSCRIPT_LABEL = "transcript: ";
const PART = ".part";
/** A copy nobody has asked for in this long is made again when one does. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
/** For one batch, not the file: a long transcript takes as long as it needs. */
const READ_LIMIT_MS = 60_000;
/** Files whose reading position is kept; another is written from the start. */
const RETAINED = 256;

export function hasConversationFile(
  provider: string | undefined,
  transcript: string | null | undefined,
): boolean {
  const family = provider && providerCatalogFamily(provider as ProviderName);
  return (
    ["claude", "codex", "pi"].includes(family || "") &&
    transcript?.endsWith(".jsonl") === true
  );
}

export class ConversationFiles {
  private readonly dir: string;
  private readonly files = new Map<string, ConversationFile>();
  private readonly active = new Map<
    string,
    Promise<ConversationFileState | undefined>
  >();
  private readonly reads = new BoundedAdmission({
    running: 2,
    waiting: 256,
    perOwner: Number.POSITIVE_INFINITY,
  });
  private sweptAt = 0;

  constructor(
    private readonly deps: {
      dataDir: string;
      /** The harness's forward reader, or nothing when it has none. */
      reader(
        sessionId: string,
        signal: AbortSignal,
      ): Promise<
        | ((query: ConversationRowQuery) => Promise<ConversationRowBatch>)
        | undefined
      >;
      /** Sessions that sent a message in the user's place, by message id. */
      senders?(sessionId: string): ReadonlyMap<string, string>;
    },
  ) {
    this.dir = join(deps.dataDir, "conversations");
    this.sweepWhenDue();
  }

  /** Where the file is or will be. */
  pathOf(sessionId: string): string {
    const name = encodeURIComponent(sessionId).replaceAll("*", "%2A");
    // Longer than a file name may be, once the endings are added.
    const fits = name.length <= 200;
    return join(this.dir, `${fits ? name : sha256(name)}.md`);
  }

  /** Brings files up to date in the background, for a reader told of them. */
  refreshSoon(sessionIds: readonly string[]): void {
    for (const id of sessionIds) void this.start(id);
  }

  /**
   * Brings the file up to date. After `waitMs` it answers `complete: false`
   * with the copy there is, if any, while the reading goes on. Undefined: this
   * session has no file, or it could not be written.
   */
  async refresh(
    sessionId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ConversationFileState | undefined> {
    signal?.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    const waited = new Promise<"waited">((resolve, reject) => {
      timer = setTimeout(() => resolve("waited"), waitMs);
      stop = () => reject(signal?.reason);
      signal?.addEventListener("abort", stop, { once: true });
    });
    try {
      const done = await Promise.race([this.start(sessionId), waited]);
      return done === "waited" ? await this.behind(sessionId) : done;
    } finally {
      clearTimeout(timer);
      if (stop) signal?.removeEventListener("abort", stop);
    }
  }

  /** What there is while the file waits its turn or is being written. */
  private async behind(sessionId: string): Promise<ConversationFileState> {
    const held = this.files.get(sessionId)?.state();
    if (held) return { ...held, complete: false };
    const path = this.pathOf(sessionId);
    const stats = await stat(path).catch(() => undefined);
    return {
      path,
      bytes: stats?.size ?? 0,
      updatedAt: stats?.mtime.toISOString() ?? null,
      firstUserMessage: null,
      latestUserMessage: null,
      complete: false,
      skippedRecords: false,
    };
  }

  private start(sessionId: string): Promise<ConversationFileState | undefined> {
    let running = this.active.get(sessionId);
    if (!running) {
      running = this.advance(sessionId)
        .catch((error: unknown) => {
          getLogger().warn(
            { event: "conversation_file_failed", sessionId, error },
            "CONVERSATION_FILE: could not be brought up to date",
          );
          return undefined;
        })
        .finally(() => this.active.delete(sessionId));
      this.active.set(sessionId, running);
    }
    return running;
  }

  private async advance(
    sessionId: string,
  ): Promise<ConversationFileState | undefined> {
    this.sweepWhenDue();
    const release = await this.reads.acquire("file");
    if (typeof release === "string")
      throw new Error("Too many conversation files are waiting");
    try {
      const read = await this.deps.reader(
        sessionId,
        AbortSignal.timeout(READ_LIMIT_MS),
      );
      const path = this.pathOf(sessionId);
      let file = this.files.get(sessionId);
      this.files.delete(sessionId);
      if (!read) {
        await rm(path, { force: true });
        return undefined;
      }
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (!file || (await file.isStale()))
        file = new ConversationFile(path, `Session ${sessionId}`);
      // Held again only once it is written: after an error it starts over.
      await file.advance(read, this.deps.senders?.(sessionId));
      this.files.set(sessionId, file);
      if (this.files.size > RETAINED)
        this.files.delete(this.files.keys().next().value!);
      return file.state();
    } finally {
      release();
    }
  }

  private sweepWhenDue() {
    if (Date.now() - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = Date.now();
    void this.sweep().catch((error: unknown) =>
      getLogger().warn(
        { event: "conversation_file_sweep_failed", error },
        "CONVERSATION_FILE: old copies were not removed",
      ),
    );
  }

  /** Removes copies whose transcript is gone, and ones long unused. */
  async sweep(): Promise<void> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    for (const name of names) {
      const path = join(this.dir, name);
      const copy = name.endsWith(PART) ? path.slice(0, -PART.length) : path;
      if (!copy.endsWith(".md")) continue;
      // A part nobody is writing was left by a server that stopped.
      if (await isWanted(path, copy !== path)) continue;
      const writing = [...this.active.keys()].some(
        (id) => this.pathOf(id) === copy,
      );
      if (!writing) await rm(path, { force: true });
    }
  }
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Whether to keep a file: a current copy, or one YA did not make. */
async function isWanted(path: string, isPart: boolean): Promise<boolean> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return true;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(8192), 0, 8192);
    const label = buffer.toString("utf8", 0, bytesRead).split("\n")[1];
    // Not a copy YA made, so not one to remove.
    if (!label?.startsWith(TRANSCRIPT_LABEL)) return !isPart || bytesRead > 0;
    if (isPart) return false;
    const kept = await stat(label.slice(TRANSCRIPT_LABEL.length)).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
    // Last and by path, so that a copy just made or updated shows its time.
    return kept && Date.now() - (await stat(path)).mtimeMs <= KEEP_MS;
  } finally {
    await file.close();
  }
}
