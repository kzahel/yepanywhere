import type { BrowserSettingsBackupValues } from "@yep-anywhere/shared";
import {
  applyBrowserSettingsValues,
  BROWSER_SETTINGS_BACKUP_KEYS,
  type PortableSettingKey,
  type PortableSettings,
} from "./browserSettingsBackup";
import { localWebFontKeys } from "./settingsWebFonts";

/**
 * Clipboard form of the portable browser preference set, for carrying
 * preferences between YA servers (topics/settings-ui-placement.md
 * § Explicit browser-settings transfer). It holds the same allowlisted keys as
 * the server slot, so no credential or host-bound state enters the text.
 */
export const CLIENT_SETTINGS_DOCUMENT_KIND = "ya-client-settings";
export const CLIENT_SETTINGS_DOCUMENT_VERSION = 2;

export interface ClientSettingsDocument {
  kind: typeof CLIENT_SETTINGS_DOCUMENT_KIND;
  version: typeof CLIENT_SETTINGS_DOCUMENT_VERSION;
  /** Browser host the copy was made from; informational only. */
  sourceHost: string;
  copiedAt: string;
  settings: PortableSettings;
}

export type ClientSettingsDocumentProblem =
  | "not-json"
  | "wrong-kind"
  | "unsupported-version"
  | "malformed";

export class ClientSettingsDocumentError extends Error {
  constructor(readonly problem: ClientSettingsDocumentProblem) {
    super(`Invalid client settings document: ${problem}`);
    this.name = "ClientSettingsDocumentError";
  }
}

export function formatClientSettingsDocument(
  settings: BrowserSettingsBackupValues,
  sourceHost: string,
  copiedAt: Date = new Date(),
  keys: readonly PortableSettingKey[] = BROWSER_SETTINGS_BACKUP_KEYS,
): string {
  const local = localWebFontKeys(settings);
  const document: ClientSettingsDocument = {
    kind: CLIENT_SETTINGS_DOCUMENT_KIND,
    version: CLIENT_SETTINGS_DOCUMENT_VERSION,
    sourceHost,
    copiedAt: copiedAt.toISOString(),
    settings: Object.fromEntries(
      keys
        .filter((key) => !local.has(key))
        .map((key) => [key, settings[key] ?? null]),
    ),
  };
  return JSON.stringify(document, null, 2);
}

export interface ParsedClientSettings {
  document: ClientSettingsDocument;
  /** Keys this client does not treat as portable; never applied. */
  ignoredKeys: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate pasted text. Unknown keys, such as ones from a newer client, are
 * dropped and reported rather than rejected; anything else malformed throws.
 */
export function parseClientSettingsDocument(
  text: string,
  current: BrowserSettingsBackupValues = {},
): ParsedClientSettings {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim());
  } catch {
    throw new ClientSettingsDocumentError("not-json");
  }
  if (!isRecord(raw) || raw.kind !== CLIENT_SETTINGS_DOCUMENT_KIND) {
    throw new ClientSettingsDocumentError("wrong-kind");
  }
  if (raw.version !== 1 && raw.version !== CLIENT_SETTINGS_DOCUMENT_VERSION) {
    throw new ClientSettingsDocumentError("unsupported-version");
  }
  const { settings } = raw;
  if (!isRecord(settings)) throw new ClientSettingsDocumentError("malformed");
  const local = new Set([
    ...localWebFontKeys(current, settings),
    ...localWebFontKeys(settings, current),
  ]);
  const portable: PortableSettings = {};
  for (const key of BROWSER_SETTINGS_BACKUP_KEYS) {
    if (!Object.hasOwn(settings, key) || local.has(key)) continue;
    const value = settings[key];
    if (typeof value !== "string" && !(raw.version === 2 && value === null)) {
      throw new ClientSettingsDocumentError("malformed");
    }
    portable[key] = value;
  }
  return {
    document: {
      kind: CLIENT_SETTINGS_DOCUMENT_KIND,
      version: CLIENT_SETTINGS_DOCUMENT_VERSION,
      sourceHost: typeof raw.sourceHost === "string" ? raw.sourceHost : "",
      copiedAt: typeof raw.copiedAt === "string" ? raw.copiedAt : "",
      settings: portable,
    },
    ignoredKeys: Object.keys(settings).filter(
      (key) => !Object.hasOwn(portable, key),
    ),
  };
}

export interface ClientSettingChange {
  key: PortableSettingKey;
  /** null means the setting is unset and the browser uses its default. */
  from: string | null;
  to: string | null;
}

/** Omitted keys stay local. An explicit null restores the receiving default. */
export function diffClientSettings(
  current: BrowserSettingsBackupValues,
  incoming: PortableSettings,
): ClientSettingChange[] {
  const changes: ClientSettingChange[] = [];
  for (const key of BROWSER_SETTINGS_BACKUP_KEYS) {
    if (!Object.hasOwn(incoming, key)) continue;
    const from = current[key] ?? null;
    const to = incoming[key] ?? null;
    if (from !== to) changes.push({ key, from, to });
  }
  return changes;
}

/** Apply only the changes shown in the preview. */
export function applyClientSettingChanges(
  changes: readonly ClientSettingChange[],
): void {
  applyBrowserSettingsValues(
    Object.fromEntries(changes.map(({ key, to }) => [key, to])),
    changes.map(({ key }) => key),
  );
}
