/**
 * Time-limited access to a host: a window the user opens with a one-time code.
 * Contract: topics/timed-access.md.
 */

/** How the server learns whether a window is open. */
export type TimedAccessStatusSource =
  /** An OpenSSH user certificate, whose own validity is the window. */
  | { kind: "ssh-certificate"; path: string }
  /** Exit 0 means open; a last output line may give the expiry. */
  | { kind: "command"; command: string };

/** One configured access. Commands run on the server host as its account. */
export interface TimedAccessDefinition {
  id: string;
  label: string;
  status: TimedAccessStatusSource;
  /** Shell command that opens the window; it never contains the code. */
  openCommand: string;
  /** Shell command that ends the window early; without one it cannot be. */
  closeCommand?: string;
  /** Extra environment variable that also receives the code. */
  codeVariable?: string;
  codeDigits: number;
  defaultHours: number;
  maxHours: number;
}

export interface TimedAccessSettings {
  enabled: boolean;
  accesses: TimedAccessDefinition[];
}

/** A command waiting for the window, or one that waited recently. */
export interface TimedAccessRequest {
  since: number;
  /** Commands still waiting now. */
  waiting: number;
  /** YA sessions that asked; empty when the asker named none. */
  sessionIds: string[];
}

export type TimedAccessAction = "open" | "close";

/** What a browser shows; it holds no command, path or code. */
export interface TimedAccessState {
  id: string;
  label: string;
  open: boolean;
  /** Epoch milliseconds; null while closed or when the end is unknown. */
  expiresAt: number | null;
  /** Whether the user can end it before its time. */
  canClose: boolean;
  /** The command running now. */
  busy: TimedAccessAction | null;
  error: { during: TimedAccessAction; text: string } | null;
  request: TimedAccessRequest | null;
  codeDigits: number;
  defaultHours: number;
  maxHours: number;
}

export interface TimedAccessSnapshot {
  enabled: boolean;
  accesses: TimedAccessState[];
}

export const DEFAULT_TIMED_ACCESS_SETTINGS: TimedAccessSettings = {
  enabled: false,
  accesses: [],
};

export const TIMED_ACCESS_LIMITS = {
  accesses: 16,
  labelLength: 60,
  commandLength: 2000,
  minCodeDigits: 4,
  maxCodeDigits: 10,
  maxHours: 168,
} as const;

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function text(input: unknown, max: number): string | undefined {
  if (typeof input !== "string") return undefined;
  const value = input.trim();
  return value && value.length <= max && !value.includes("\0")
    ? value
    : undefined;
}

function integer(input: unknown, min: number, max: number) {
  return Number.isInteger(input) &&
    (input as number) >= min &&
    (input as number) <= max
    ? (input as number)
    : undefined;
}

function parseStatus(input: unknown): TimedAccessStatusSource | undefined {
  if (!input || typeof input !== "object") return undefined;
  const source = input as Record<string, unknown>;
  const limit = TIMED_ACCESS_LIMITS.commandLength;
  if (source.kind === "ssh-certificate") {
    const path = text(source.path, limit);
    return path ? { kind: "ssh-certificate", path } : undefined;
  }
  if (source.kind === "command") {
    const command = text(source.command, limit);
    return command ? { kind: "command", command } : undefined;
  }
  return undefined;
}

function parseDefinition(input: unknown): TimedAccessDefinition | string {
  if (!input || typeof input !== "object") return "access must be an object";
  const raw = input as Record<string, unknown>;
  const limits = TIMED_ACCESS_LIMITS;
  const id = typeof raw.id === "string" && ID.test(raw.id) ? raw.id : undefined;
  if (!id) return "id must be lowercase letters, digits and hyphens";
  const label = text(raw.label, limits.labelLength);
  if (!label) return `${id}: name is required`;
  const status = parseStatus(raw.status);
  if (!status) return `${id}: a certificate file or check command is required`;
  const openCommand = text(raw.openCommand, limits.commandLength);
  if (!openCommand) return `${id}: an opening command is required`;
  const closeCommand =
    raw.closeCommand === undefined || raw.closeCommand === ""
      ? undefined
      : text(raw.closeCommand, limits.commandLength);
  if (raw.closeCommand && !closeCommand)
    return `${id}: invalid closing command`;
  const codeVariable =
    raw.codeVariable === undefined || raw.codeVariable === ""
      ? undefined
      : raw.codeVariable;
  if (
    codeVariable !== undefined &&
    (typeof codeVariable !== "string" || !VARIABLE.test(codeVariable))
  )
    return `${id}: invalid environment variable name`;
  const codeDigits = integer(
    raw.codeDigits,
    limits.minCodeDigits,
    limits.maxCodeDigits,
  );
  if (!codeDigits) return `${id}: invalid code length`;
  const maxHours = integer(raw.maxHours, 1, limits.maxHours);
  const defaultHours = integer(raw.defaultHours, 1, limits.maxHours);
  if (!maxHours || !defaultHours || defaultHours > maxHours)
    return `${id}: invalid duration`;
  return {
    id,
    label,
    status,
    openCommand,
    ...(closeCommand ? { closeCommand } : {}),
    ...(codeVariable ? { codeVariable } : {}),
    codeDigits,
    defaultHours,
    maxHours,
  };
}

/** The validated settings, or the reason they are refused. */
export function parseTimedAccessSettings(
  input: unknown,
): { ok: true; settings: TimedAccessSettings } | { ok: false; error: string } {
  if (!input || typeof input !== "object")
    return { ok: false, error: "settings must be an object" };
  const raw = input as Record<string, unknown>;
  if (typeof raw.enabled !== "boolean")
    return { ok: false, error: "enabled must be a boolean" };
  if (!Array.isArray(raw.accesses))
    return { ok: false, error: "accesses must be a list" };
  if (raw.accesses.length > TIMED_ACCESS_LIMITS.accesses)
    return { ok: false, error: "too many accesses" };
  const accesses: TimedAccessDefinition[] = [];
  for (const entry of raw.accesses) {
    const parsed = parseDefinition(entry);
    if (typeof parsed === "string") return { ok: false, error: parsed };
    if (accesses.some((other) => other.id === parsed.id))
      return { ok: false, error: `${parsed.id}: id is already used` };
    accesses.push(parsed);
  }
  return { ok: true, settings: { enabled: raw.enabled, accesses } };
}
