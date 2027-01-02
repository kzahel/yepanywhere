import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TIMED_ACCESS_SETTINGS,
  type TimedAccessAction,
  type TimedAccessDefinition,
  type TimedAccessSettings,
  type TimedAccessSnapshot,
  type TimedAccessState,
} from "@yep-anywhere/shared";
import { registerIdleSweep } from "../lib/processIdleSweep.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { EventBus } from "../watcher/EventBus.js";
import { type CommandResult, runCommand } from "./run-command.js";
import { readCertificateValidity } from "./ssh-certificate.js";
import { ACCESS_COMMAND_VARIABLE } from "./wait-protocol.js";

const COMMAND_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 10_000;
/** Several tabs reading at once share one run of a check command. */
const COMMAND_STATUS_FRESH_MS = 5_000;
/** An unanswered request stays visible this long after its command gave up. */
const REQUEST_RETENTION_MS = 60 * 60 * 1000;
const MAX_ERROR_LENGTH = 400;

interface Window {
  open: boolean;
  expiresAt: number | null;
}

interface Waiter {
  sessionId: string | undefined;
  settle: (outcome: WaitOutcome) => void;
}

interface Entry {
  window: Window;
  checkedAt: number;
  checking: Promise<void> | undefined;
  busy: TimedAccessAction | null;
  error: TimedAccessState["error"];
  waiters: Set<Waiter>;
  requestedAt: number | null;
  requestedBy: Set<string>;
}

export type WaitOutcome =
  | { state: "open"; expiresAt: number | null }
  | { state: "declined" }
  | { state: "unavailable" };

export type ActionResult =
  | { ok: true }
  | { ok: false; reason: "unknown" | "busy" | "invalid" | "failed" };

export interface TimedAccessServiceOptions {
  settings: Pick<ServerSettingsService, "getSetting" | "updateSettings">;
  eventBus?: EventBus;
  /** Program ssh runs to obtain the code; absent leaves ssh's own behavior. */
  askpassPath?: () => Promise<string | undefined>;
  run?: typeof runCommand;
  now?: () => number;
}

const CLOSED: Window = { open: false, expiresAt: null };

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Epoch seconds, or any date the runtime parses, on the last output line. */
export function parseExpiry(output: string): number | null {
  const last = output.trim().split("\n").at(-1)?.trim() ?? "";
  if (/^\d{9,11}$/.test(last)) return Number(last) * 1000;
  const parsed = /\d{4}-\d{2}-\d{2}/.test(last) ? Date.parse(last) : Number.NaN;
  return Number.isNaN(parsed) ? null : parsed;
}

/** The end of the command's output, without the code it was given. */
function failureText(result: CommandResult, code: string): string {
  if (result.timedOut) return "The command took too long.";
  const output = (result.stderr.trim() || result.stdout.trim())
    .replaceAll(code, "•".repeat(code.length))
    .slice(-MAX_ERROR_LENGTH)
    .trim();
  return output || `The command failed (exit ${result.code ?? "?"}).`;
}

/**
 * Owns the configured access windows: whether each is open, opening one with a
 * code the user typed, and the commands waiting for it. The code lives only in
 * the arguments of `open` and the environment of the command it starts.
 */
export class TimedAccessService {
  private readonly entries = new Map<string, Entry>();
  private readonly run: typeof runCommand;
  private readonly now: () => number;
  private stopWatching: (() => void) | undefined;

  constructor(private readonly options: TimedAccessServiceOptions) {
    this.run = options.run ?? runCommand;
    this.now = options.now ?? Date.now;
  }

  settings(): TimedAccessSettings {
    return (
      this.options.settings.getSetting("timedAccess") ??
      DEFAULT_TIMED_ACCESS_SETTINGS
    );
  }

  async configure(settings: TimedAccessSettings): Promise<void> {
    await this.options.settings.updateSettings({ timedAccess: settings });
    for (const [id, entry] of this.entries) {
      this.outdate(entry);
      if (this.definition(id)) continue;
      for (const waiter of [...entry.waiters])
        waiter.settle({ state: "unavailable" });
      this.entries.delete(id);
    }
    await this.snapshot();
    this.publish();
  }

  /** Re-reads every window, releasing commands whose window is now open. */
  async snapshot(): Promise<TimedAccessSnapshot> {
    const { enabled, accesses } = this.settings();
    if (enabled) await Promise.all(accesses.map((item) => this.refresh(item)));
    return this.current();
  }

  async open(id: string, code: string, hours?: number): Promise<ActionResult> {
    const definition = this.definition(id);
    if (!definition) return { ok: false, reason: "unknown" };
    const duration = hours ?? definition.defaultHours;
    if (
      !/^\d+$/.test(code) ||
      code.length !== definition.codeDigits ||
      !Number.isInteger(duration) ||
      duration < 1 ||
      duration > definition.maxHours
    )
      return { ok: false, reason: "invalid" };
    return this.perform(definition, "open", definition.openCommand, code, {
      ...(definition.codeVariable ? { [definition.codeVariable]: code } : {}),
      YEP_ACCESS_CODE: code,
      YEP_ACCESS_HOURS: String(duration),
    });
  }

  /** Ends the window before its time. */
  async close(id: string): Promise<ActionResult> {
    const definition = this.definition(id);
    if (!definition) return { ok: false, reason: "unknown" };
    const { closeCommand } = definition;
    if (!closeCommand) return { ok: false, reason: "invalid" };
    return this.perform(definition, "close", closeCommand, "", {});
  }

  /** Runs a command, then believes only what the host shows afterwards. */
  private async perform(
    definition: TimedAccessDefinition,
    action: TimedAccessAction,
    command: string,
    code: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<ActionResult> {
    const entry = this.entry(definition.id);
    // A second code would race the first, and a one-time code is spent once.
    if (entry.busy) return { ok: false, reason: "busy" };
    const fail = (text: string) => {
      entry.error = { during: action, text };
    };
    entry.busy = action;
    entry.error = null;
    this.publish();
    try {
      const askpass =
        action === "open" ? await this.options.askpassPath?.() : undefined;
      const result = await this.run(
        command,
        {
          ...process.env,
          ...(askpass
            ? {
                SSH_ASKPASS: askpass,
                SSH_ASKPASS_REQUIRE: "force",
                DISPLAY: process.env.DISPLAY || ":0",
              }
            : {}),
          ...environment,
          [ACCESS_COMMAND_VARIABLE]: "1",
        },
        COMMAND_TIMEOUT_MS,
      );
      this.outdate(entry);
      const window = await this.refresh(definition);
      if (result.code !== 0) fail(failureText(result, code));
      else if (action === "open" && !window.open)
        fail("The command succeeded, but the access still reads as closed.");
      else if (action === "close" && window.open)
        fail("The command succeeded, but the access still reads as open.");
    } catch {
      fail("The command could not be run.");
    } finally {
      entry.busy = null;
      this.publish();
    }
    return entry.error ? { ok: false, reason: "failed" } : { ok: true };
  }

  /** The user refuses: every waiting command is told at once. */
  decline(id: string): boolean {
    if (!this.definition(id)) return false;
    const entry = this.entry(id);
    for (const waiter of [...entry.waiters])
      waiter.settle({ state: "declined" });
    entry.requestedAt = null;
    entry.requestedBy.clear();
    entry.error = null;
    this.publish();
    return true;
  }

  /**
   * Resolves when the window is open, at once if it already is. `onWaiting`
   * runs once the user has been asked. Aborting withdraws the command but
   * leaves the question on screen.
   */
  async wait(
    id: string,
    options: {
      sessionId?: string;
      signal: AbortSignal;
      onWaiting?: () => void;
    },
  ): Promise<WaitOutcome> {
    const definition = this.definition(id);
    if (!definition) return { state: "unavailable" };
    const window = await this.refresh(definition);
    if (window.open) return { state: "open", expiresAt: window.expiresAt };
    if (options.signal.aborted || !this.definition(id))
      return { state: "unavailable" };
    const entry = this.entry(id);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        sessionId: options.sessionId,
        settle: (outcome) => {
          if (!entry.waiters.delete(waiter)) return;
          options.signal.removeEventListener("abort", withdraw);
          resolve(outcome);
        },
      };
      const withdraw = () => {
        waiter.settle({ state: "unavailable" });
        this.publish();
      };
      options.signal.addEventListener("abort", withdraw, { once: true });
      entry.waiters.add(waiter);
      if (entry.requestedAt === null || this.requestExpired(entry)) {
        entry.requestedAt = this.now();
        entry.requestedBy.clear();
      }
      if (options.sessionId) entry.requestedBy.add(options.sessionId);
      this.publish();
      this.watchQuestions();
      options.onWaiting?.();
    });
  }

  private definition(id: string): TimedAccessDefinition | undefined {
    const { enabled, accesses } = this.settings();
    return enabled ? accesses.find((item) => item.id === id) : undefined;
  }

  private entry(id: string): Entry {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = {
        window: CLOSED,
        checkedAt: 0,
        checking: undefined,
        busy: null,
        error: null,
        waiters: new Set(),
        requestedAt: null,
        requestedBy: new Set(),
      };
      this.entries.set(id, entry);
    }
    return entry;
  }

  private requestExpired(entry: Entry): boolean {
    return (
      entry.waiters.size === 0 &&
      entry.requestedAt !== null &&
      this.now() - entry.requestedAt > REQUEST_RETENTION_MS
    );
  }

  /** Drops what is known, and the result of any check already running. */
  private outdate(entry: Entry): void {
    entry.checkedAt = 0;
    entry.checking = undefined;
  }

  private async refresh(definition: TimedAccessDefinition): Promise<Window> {
    const entry = this.entry(definition.id);
    const reusable =
      definition.status.kind === "command" &&
      this.now() - entry.checkedAt < COMMAND_STATUS_FRESH_MS;
    if (!reusable) await (entry.checking ?? this.check(definition, entry));
    return entry.window;
  }

  private check(definition: TimedAccessDefinition, entry: Entry) {
    const checking = this.read(definition).then(
      (window) => {
        if (entry.checking !== checking) return;
        entry.checking = undefined;
        entry.checkedAt = this.now();
        this.adopt(entry, window);
      },
      (error: unknown) => {
        if (entry.checking === checking) entry.checking = undefined;
        throw error;
      },
    );
    entry.checking = checking;
    return checking;
  }

  /** Takes a window just read, and tells pages and commands what changed. */
  private adopt(entry: Entry, window: Window): void {
    const { open, expiresAt } = window;
    const answered =
      open && (entry.waiters.size > 0 || entry.requestedAt !== null);
    const changed =
      open !== entry.window.open || expiresAt !== entry.window.expiresAt;
    entry.window = window;
    if (answered) {
      for (const waiter of [...entry.waiters])
        waiter.settle({ state: "open", expiresAt });
      entry.requestedAt = null;
      entry.requestedBy.clear();
      entry.error = null;
    }
    if (answered || changed) this.publish();
  }

  /**
   * While a question is on screen: notice an access opened outside the panel,
   * and withdraw the question once it is too old.
   */
  private watchQuestions(): void {
    this.stopWatching ??= registerIdleSweep(() => {
      let asked = false;
      for (const [id, entry] of this.entries) {
        if (entry.requestedAt === null) continue;
        if (this.requestExpired(entry)) {
          entry.requestedAt = null;
          entry.requestedBy.clear();
          this.publish();
          continue;
        }
        asked = true;
        const definition = this.definition(id);
        if (definition && entry.waiters.size > 0)
          void this.refresh(definition).catch(() => undefined);
      }
      if (asked) return;
      this.stopWatching?.();
      this.stopWatching = undefined;
    });
  }

  private async read({ status }: TimedAccessDefinition): Promise<Window> {
    const now = this.now();
    if (status.kind === "ssh-certificate") {
      const text = await readFile(expandHome(status.path), "utf8").catch(
        () => "",
      );
      const validity = readCertificateValidity(text);
      if (!validity || validity.validAfter > now) return CLOSED;
      const { validBefore } = validity;
      return validBefore !== null && validBefore <= now
        ? CLOSED
        : { open: true, expiresAt: validBefore };
    }
    const result = await this.run(
      status.command,
      { ...process.env, [ACCESS_COMMAND_VARIABLE]: "1" },
      STATUS_TIMEOUT_MS,
    );
    if (result.code !== 0) return CLOSED;
    const expiresAt = parseExpiry(result.stdout);
    return expiresAt !== null && expiresAt <= now
      ? CLOSED
      : { open: true, expiresAt };
  }

  private current(): TimedAccessSnapshot {
    const { enabled, accesses } = this.settings();
    return {
      enabled,
      accesses: enabled ? accesses.map((item) => this.state(item)) : [],
    };
  }

  private state(definition: TimedAccessDefinition): TimedAccessState {
    const entry = this.entry(definition.id);
    const { expiresAt } = entry.window;
    const open =
      entry.window.open && (expiresAt === null || expiresAt > this.now());
    return {
      id: definition.id,
      label: definition.label,
      open,
      expiresAt: open ? expiresAt : null,
      canClose: definition.closeCommand !== undefined,
      busy: entry.busy,
      error: entry.error,
      request:
        entry.requestedAt === null || this.requestExpired(entry)
          ? null
          : {
              since: entry.requestedAt,
              waiting: entry.waiters.size,
              sessionIds: [...entry.requestedBy],
            },
      codeDigits: definition.codeDigits,
      defaultHours: definition.defaultHours,
      maxHours: definition.maxHours,
    };
  }

  private publish(): void {
    this.options.eventBus?.emit({
      type: "timed-access-changed",
      snapshot: this.current(),
      timestamp: new Date(this.now()).toISOString(),
    });
  }
}
