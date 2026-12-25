import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import {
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

/** The user's own words, or undefined for a row the harness or YA wrote. */
function authoredText(text: string): string | undefined {
  const command = parseCommandTurn(text);
  if (command) return formatCommandTurn(command);
  const message = { type: "user", content: text };
  if (
    !isRealUserTurn(message) ||
    isTaskNotificationMessage(message) ||
    parseLocalCommandStdout(text) !== null ||
    /^\[Request interrupted by user[^\]]*\]$/.test(text.trim())
  )
    return undefined;
  const typed = stripIdeMetadata(
    stripMachineControlPrompt(stripAgentApiBootstrapPrefix(text)),
  )
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(SENT_STAMP, "$1")
    .trim();
  return typed && typed !== PROJECT_BOSS_START_TEXT ? typed : undefined;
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
  updatedAt: string;
  firstUserMessage: UserExcerpt | null;
  latestUserMessage: UserExcerpt | null;
  /** All finished records are in the file, and none is being written. */
  complete: boolean;
  skippedRecords: boolean;
}

type Tools = { segment: number; from: number; to: number; names: string[] };
type Senders = ReadonlyMap<string, string> | undefined;

const when = (timestamp?: string) =>
  timestamp ? ` ${timestamp.replace(/\.\d+Z$/, "Z")}` : "";

function toolLine({ from, to, names }: Tools): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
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
  private updatedAt = new Date().toISOString();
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
    if (this.cursor === undefined) return false;
    const size = await stat(this.path).then(
      (stats) => stats.size,
      () => -1,
    );
    return size !== this.bytes;
  }

  state(): ConversationFileState | undefined {
    if (this.cursor === undefined) return undefined;
    return {
      path: this.path,
      bytes: this.bytes,
      updatedAt: this.updatedAt,
      firstUserMessage: this.first,
      latestUserMessage: this.latest,
      complete: this.complete,
      skippedRecords: this.skipped,
    };
  }

  /** Reads on to the transcript's end. */
  async advance(
    read: (query: ConversationRowQuery) => Promise<ConversationRowBatch>,
    senders: Senders,
    signal: AbortSignal,
  ): Promise<void> {
    let file: FileHandle | undefined;
    this.complete = false;
    try {
      for (;;) {
        const batch = await read({ cursor: this.cursor, signal });
        if (!file || batch.restarted) {
          const fresh = this.cursor === undefined || batch.restarted;
          await file?.close();
          file = undefined;
          file = await open(this.path, fresh ? "w" : "r+", 0o600);
          if (fresh) this.reset();
        }
        await this.write(file, batch, senders);
        this.complete = batch.done && !batch.unfinished;
        if (batch.done) return;
      }
    } finally {
      await file?.close();
    }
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
    await file.write(text, 0, text.length, this.settled);
    const bytes = this.settled + text.length;
    if (bytes < this.bytes) await file.truncate(bytes);
    if (batch.rows.length || !this.settled)
      this.updatedAt = new Date().toISOString();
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
      this.tools ??= {
        segment: row.segment,
        from: row.line,
        to: row.line,
        names: [],
      };
      this.tools.to = row.line;
      this.tools.names.push(row.name);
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
/** A copy nobody has asked for in this long is made again when one does. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
const REFRESH_LIMIT_MS = 60_000;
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
    Promise<ConversationFile | undefined>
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
    return join(this.dir, `${encodeURIComponent(sessionId)}.md`);
  }

  /** Brings files up to date in the background, for a reader told of them. */
  refreshSoon(sessionIds: readonly string[]): void {
    for (const id of sessionIds)
      void this.start(id).catch((error: unknown) =>
        getLogger().warn(
          { event: "conversation_file_failed", sessionId: id, error },
          "CONVERSATION_FILE: could not be brought up to date",
        ),
      );
  }

  /**
   * Brings the file up to date. After `waitMs` it answers with what is written
   * so far while the reading goes on. Undefined: this session has no file.
   */
  async refresh(
    sessionId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ConversationFileState | "pending" | undefined> {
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
      return done === "waited"
        ? (this.files.get(sessionId)?.state() ?? "pending")
        : done?.state();
    } finally {
      clearTimeout(timer);
      if (stop) signal?.removeEventListener("abort", stop);
    }
  }

  private start(sessionId: string): Promise<ConversationFile | undefined> {
    let running = this.active.get(sessionId);
    if (!running) {
      running = this.advance(sessionId).finally(() =>
        this.active.delete(sessionId),
      );
      this.active.set(sessionId, running);
    }
    return running;
  }

  private async advance(
    sessionId: string,
  ): Promise<ConversationFile | undefined> {
    this.sweepWhenDue();
    const signal = AbortSignal.timeout(REFRESH_LIMIT_MS);
    const release = await this.reads.acquire("file", signal);
    if (typeof release === "string")
      throw new Error("Too many conversation files are being written");
    try {
      const read = await this.deps.reader(sessionId, signal);
      const path = this.pathOf(sessionId);
      if (!read) {
        this.files.delete(sessionId);
        await rm(path, { force: true });
        return undefined;
      }
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      let file = this.files.get(sessionId);
      if (!file || (await file.isStale()))
        file = new ConversationFile(path, `Session ${sessionId}`);
      this.files.delete(sessionId);
      this.files.set(sessionId, file);
      if (this.files.size > RETAINED)
        this.files.delete(this.files.keys().next().value!);
      try {
        await file.advance(read, this.deps.senders?.(sessionId), signal);
      } catch (error) {
        // What was read stays readable; an incomplete write is not continued.
        if (!signal.aborted) this.files.delete(sessionId);
        throw error;
      }
      return file;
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
      if (!name.endsWith(".md")) continue;
      const path = join(this.dir, name);
      if (!(await isWanted(path))) await rm(path, { force: true });
    }
  }
}

async function isWanted(path: string): Promise<boolean> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return true;
  try {
    if (Date.now() - (await file.stat()).mtimeMs > KEEP_MS) return false;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(8192), 0, 8192);
    const transcript = buffer
      .subarray(0, bytesRead)
      .toString("utf8")
      .split("\n")
      .find((line) => line.startsWith(TRANSCRIPT_LABEL))
      ?.slice(TRANSCRIPT_LABEL.length);
    if (!transcript) return false;
    return await stat(transcript).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
  } finally {
    await file.close();
  }
}
