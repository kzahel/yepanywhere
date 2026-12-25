import type {
  OpenCodeMessage,
  OpenCodeSessionEntry,
  OpenCodeStoredPart,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { ContextUsage, SessionSummary } from "../supervisor/types.js";
import {
  canonicalModelId,
  contextUsageFromTokens,
  dateFromMillis,
  numberField,
  stringField,
  truncateTitle,
} from "./opencode-summary-fields.js";

export interface OpenCodeCliListSession {
  id?: unknown;
  title?: unknown;
  directory?: unknown;
  created?: unknown;
  updated?: unknown;
  projectId?: unknown;
  projectID?: unknown;
  parentID?: unknown;
  parentId?: unknown;
}

interface OpenCodeExportSessionInfo {
  id?: unknown;
  directory?: unknown;
  title?: unknown;
  projectID?: unknown;
  parentID?: unknown;
  model?: unknown;
  time?: {
    created?: unknown;
    updated?: unknown;
  };
}

interface OpenCodeExportMessage {
  info?: unknown;
  parts?: unknown;
}

export interface OpenCodeExport {
  info?: OpenCodeExportSessionInfo;
  messages?: OpenCodeExportMessage[];
}

export function parseJsonOutput(output: string): unknown {
  const trimmed = output.trim();
  const objectStart = trimmed.indexOf("{");
  const arrayStart = trimmed.indexOf("[");
  const starts = [objectStart, arrayStart].filter((index) => index >= 0);
  if (starts.length === 0) return null;
  const jsonStart = Math.min(...starts);

  try {
    return JSON.parse(trimmed.slice(jsonStart));
  } catch {
    return null;
  }
}

export function cliListSessionParentId(
  session: OpenCodeCliListSession,
): string | undefined {
  return stringField(session.parentID) ?? stringField(session.parentId);
}

export function cliListSessionBelongsToProject(
  session: OpenCodeCliListSession,
  projectPath: string,
): boolean {
  const directory = stringField(session.directory);
  return !directory || directory === projectPath;
}

export function exportBelongsToProject(
  exported: OpenCodeExport,
  projectPath: string,
): boolean {
  const directory = stringField(exported.info?.directory);
  return !directory || directory === projectPath;
}

export function exportMessagesToEntries(
  exported: OpenCodeExport,
  afterMessageId?: string,
): OpenCodeSessionEntry[] {
  const messages = Array.isArray(exported.messages) ? exported.messages : [];
  const entries: OpenCodeSessionEntry[] = [];
  let foundAfterMessage = !afterMessageId;

  for (const exportedMessage of messages) {
    const message = asOpenCodeMessage(exportedMessage.info);
    if (!message) continue;

    if (!foundAfterMessage) {
      if (message.id === afterMessageId) {
        foundAfterMessage = true;
      }
      continue;
    }

    const parts = Array.isArray(exportedMessage.parts)
      ? exportedMessage.parts
          .map((part) => asOpenCodeStoredPart(part))
          .filter((part): part is OpenCodeStoredPart => Boolean(part))
      : [];
    entries.push({ message, parts });
  }

  return entries;
}

function asOpenCodeMessage(value: unknown): OpenCodeMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const id = stringField(raw.id);
  const role = stringField(raw.role);
  if (!id || (role !== "user" && role !== "assistant")) {
    return null;
  }
  const sessionID =
    stringField(raw.sessionID) ??
    stringField(raw.sessionId) ??
    stringField(raw.session_id) ??
    "";

  return {
    ...raw,
    id,
    sessionID,
    role,
  } as OpenCodeMessage;
}

function asOpenCodeStoredPart(value: unknown): OpenCodeStoredPart | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const type = stringField(raw.type);
  if (!type) return null;
  return raw as OpenCodeStoredPart;
}

export function summaryFromCliListSession(
  session: OpenCodeCliListSession,
  projectId: UrlProjectId,
): SessionSummary | null {
  const id = stringField(session.id);
  if (!id) return null;

  const title = stringField(session.title)?.trim() || null;
  const updatedAt = dateFromMillis(
    numberField(session.updated) ?? numberField(session.created),
  );
  const createdAt = dateFromMillis(
    numberField(session.created) ?? numberField(session.updated),
  );

  return {
    id,
    projectId,
    title: truncateTitle(title),
    fullTitle: title,
    createdAt,
    updatedAt,
    messageCount: 1,
    ownership: { owner: "none" },
    provider: "opencode",
  };
}

export function summaryFromExport(
  exported: OpenCodeExport,
  entries: OpenCodeSessionEntry[],
  projectId: UrlProjectId,
): SessionSummary | null {
  const id =
    stringField(exported.info?.id) ??
    entries.find((entry) => entry.message.sessionID)?.message.sessionID;
  if (!id) return null;

  const exportTitle = stringField(exported.info?.title)?.trim() || null;
  const firstUserText = firstUserTextFromEntries(entries);
  const fullTitle =
    exportTitle && exportTitle !== "Yep Anywhere Session"
      ? exportTitle
      : (firstUserText ?? exportTitle);
  const model = modelFromExport(exported, entries);
  const createdAt = dateFromMillis(
    numberField(exported.info?.time?.created) ??
      entries[0]?.message.time?.created,
  );
  const lastMessage = entries[entries.length - 1]?.message;
  const updatedAt = dateFromMillis(
    numberField(exported.info?.time?.updated) ??
      lastMessage?.time?.completed ??
      lastMessage?.time?.created,
  );

  return {
    id,
    projectId,
    title: truncateTitle(fullTitle),
    fullTitle,
    createdAt,
    updatedAt,
    messageCount: entries.length,
    ownership: { owner: "none" },
    contextUsage: extractContextUsageFromEntries(entries, model),
    provider: "opencode",
    model,
  };
}

function firstUserTextFromEntries(
  entries: OpenCodeSessionEntry[],
): string | null {
  for (const entry of entries) {
    if (entry.message.role !== "user") continue;
    for (const part of entry.parts) {
      if (part.type === "text" && part.text?.trim()) {
        return part.text.trim();
      }
    }
  }
  return null;
}

function modelFromExport(
  exported: OpenCodeExport,
  entries: OpenCodeSessionEntry[],
): string | undefined {
  const model = exported.info?.model;
  if (typeof model === "string" && model.trim()) {
    return model.trim();
  }
  if (model && typeof model === "object" && !Array.isArray(model)) {
    const raw = model as Record<string, unknown>;
    const canonical = canonicalModelId(
      raw.providerID,
      stringField(raw.id) ?? stringField(raw.modelID),
    );
    if (canonical) return canonical;
  }

  for (const entry of entries) {
    if (entry.message.role !== "assistant") continue;
    const nested =
      entry.message.model &&
      typeof entry.message.model === "object" &&
      !Array.isArray(entry.message.model)
        ? (entry.message.model as Record<string, unknown>)
        : undefined;
    const canonical = canonicalModelId(
      entry.message.providerID ?? nested?.providerID,
      entry.message.modelID ?? stringField(nested?.modelID),
    );
    if (canonical) return canonical;
  }

  return undefined;
}

function extractContextUsageFromEntries(
  entries: OpenCodeSessionEntry[],
  model: string | undefined,
): ContextUsage | undefined {
  for (const entry of [...entries].reverse()) {
    const msg = entry.message;
    if (msg.role !== "assistant") continue;
    const usage = contextUsageFromTokens(msg.tokens, model);
    if (usage) return usage;
  }

  return undefined;
}
