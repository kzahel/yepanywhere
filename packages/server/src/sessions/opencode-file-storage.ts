import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type OpenCodeMessage,
  type OpenCodeSessionEntry,
  type OpenCodeStoredPart,
  type UrlProjectId,
  getModelContextWindow,
} from "@yep-anywhere/shared";
import type { ContextUsage, SessionSummary } from "../supervisor/types.js";
import { canonicalModelId, truncateTitle } from "./opencode-summary-fields.js";

/**
 * OpenCode storage directory structure:
 * ~/.local/share/opencode/storage/
 *   project/{projectId}.json        - Project metadata
 *   session/{projectId}/{sessionId}.json  - Session metadata
 *   message/{sessionId}/{messageId}.json  - Message metadata
 *   part/{messageId}/{partId}.json        - Message parts (text, tool-use, tool-result)
 */

/**
 * OpenCode JSON file schemas (simplified for reading)
 */
interface OpenCodeProjectJson {
  id: string;
  worktree: string;
  time?: {
    created?: number;
    updated?: number;
  };
}

export interface OpenCodeSessionJson {
  id: string;
  version?: string;
  projectID: string;
  directory?: string;
  title?: string;
  parentID?: string;
  time?: {
    created?: number;
    updated?: number;
  };
  summary?: {
    additions?: number;
    deletions?: number;
    files?: number;
  };
}

// Use OpenCodeMessage and OpenCodeStoredPart types from shared

/**
 * Find the OpenCode project ID for a given project path by scanning project files.
 *
 * OpenCode uses an opaque hash as project ID. This function reads all project
 * JSON files and returns the ID whose worktree matches the given path.
 *
 * @param projectPath - The absolute path to the project directory
 * @param storageDir - The OpenCode storage directory
 * @returns The OpenCode project ID, or null if not found
 */
export async function findOpenCodeProjectId(
  projectPath: string,
  storageDir: string,
): Promise<string | null> {
  const projectDir = join(storageDir, "project");

  try {
    const files = await readdir(projectDir);
    const jsonFiles = files.filter(
      (f) => f.endsWith(".json") && f !== "global.json",
    );

    for (const file of jsonFiles) {
      try {
        const content = await readFile(join(projectDir, file), "utf-8");
        const project = JSON.parse(content) as OpenCodeProjectJson;
        if (project.worktree === projectPath) {
          return project.id;
        }
      } catch {
        // Skip unreadable files
      }
    }
  } catch {
    // Directory doesn't exist
  }

  return null;
}

export async function readFileSessionJson(
  storageDir: string,
  openCodeProjectId: string,
  sessionId: string,
): Promise<OpenCodeSessionJson | null> {
  try {
    const content = await readFile(
      join(storageDir, "session", openCodeProjectId, `${sessionId}.json`),
      "utf-8",
    );
    return JSON.parse(content) as OpenCodeSessionJson;
  } catch {
    return null;
  }
}

export async function getFileSessionSummary(
  storageDir: string,
  openCodeProjectId: string,
  sessionId: string,
  projectId: UrlProjectId,
): Promise<SessionSummary | null> {
  const sessionPath = join(
    storageDir,
    "session",
    openCodeProjectId,
    `${sessionId}.json`,
  );

  try {
    const content = await readFile(sessionPath, "utf-8");
    const session = JSON.parse(content) as OpenCodeSessionJson;

    // Get message count and first user message for title
    const messageDir = join(storageDir, "message", sessionId);
    let messageCount = 0;
    let firstUserMessageText: string | null = null;
    let model: string | undefined;

    try {
      const messageFiles = await readdir(messageDir);
      const jsonFiles = messageFiles.filter((f) => f.endsWith(".json"));
      messageCount = jsonFiles.length;

      // Sort by filename (which contains timestamp) to get chronological order
      jsonFiles.sort();

      // Find first user message and model
      for (const file of jsonFiles) {
        const msgPath = join(messageDir, file);
        try {
          const msgContent = await readFile(msgPath, "utf-8");
          const msg = JSON.parse(msgContent) as OpenCodeMessage;

          // Track the latest assistant model (a session's model can
          // change mid-transcript); files iterate in chronological order.
          if (msg.role === "assistant" && msg.modelID) {
            model =
              canonicalModelId(msg.providerID, msg.modelID) ?? msg.modelID;
          }

          // Get first user message text
          if (!firstUserMessageText && msg.role === "user") {
            const text = await getMessageText(storageDir, msg.id);
            if (text) {
              firstUserMessageText = text;
            }
          }

          // Stop if we have both
          if (model && firstUserMessageText) break;
        } catch {
          // Skip unreadable messages
        }
      }
    } catch {
      // No messages yet
    }

    // Skip sessions with no messages
    if (messageCount === 0) {
      return null;
    }

    const stats = await stat(sessionPath);
    const contextUsage = await extractContextUsage(
      storageDir,
      sessionId,
      model,
    );

    // Use session title if available, otherwise first user message
    const fullTitle = session.title || firstUserMessageText?.trim() || null;

    return {
      id: sessionId,
      projectId,
      title: truncateTitle(fullTitle),
      fullTitle,
      createdAt: session.time?.created
        ? new Date(session.time.created).toISOString()
        : stats.birthtime.toISOString(),
      updatedAt: session.time?.updated
        ? new Date(session.time.updated).toISOString()
        : stats.mtime.toISOString(),
      messageCount,
      ownership: { owner: "none" }, // Will be updated by Supervisor
      contextUsage,
      provider: "opencode",
      model,
    };
  } catch {
    return null;
  }
}

/**
 * Load all messages for a session, optionally after a specific message ID.
 */
export async function loadSessionMessages(
  storageDir: string,
  sessionId: string,
  afterMessageId?: string,
): Promise<OpenCodeSessionEntry[]> {
  const messageDir = join(storageDir, "message", sessionId);
  const messages: OpenCodeSessionEntry[] = [];

  try {
    const messageFiles = await readdir(messageDir);
    const jsonFiles = messageFiles.filter((f) => f.endsWith(".json"));

    // Sort by filename to get chronological order
    jsonFiles.sort();

    let foundAfterMessage = !afterMessageId;

    for (const file of jsonFiles) {
      const messageId = file.replace(".json", "");

      // Skip messages until we find afterMessageId
      if (!foundAfterMessage) {
        if (messageId === afterMessageId) {
          foundAfterMessage = true;
        }
        continue;
      }

      const entry = await loadMessageEntry(storageDir, messageDir, file);
      if (entry) {
        messages.push(entry);
      }
    }
  } catch {
    // Directory doesn't exist or not readable
  }

  return messages;
}

/**
 * Load a single message with its parts as an OpenCodeSessionEntry.
 */
async function loadMessageEntry(
  storageDir: string,
  messageDir: string,
  file: string,
): Promise<OpenCodeSessionEntry | null> {
  try {
    const msgPath = join(messageDir, file);
    const content = await readFile(msgPath, "utf-8");
    const message = JSON.parse(content) as OpenCodeMessage;

    // Load parts for this message
    const parts = await loadMessageParts(storageDir, message.id);

    return { message, parts };
  } catch {
    return null;
  }
}

/**
 * Load all parts for a message.
 */
async function loadMessageParts(
  storageDir: string,
  messageId: string,
): Promise<OpenCodeStoredPart[]> {
  const partDir = join(storageDir, "part", messageId);
  const parts: OpenCodeStoredPart[] = [];

  try {
    const partFiles = await readdir(partDir);
    const jsonFiles = partFiles.filter((f) => f.endsWith(".json"));

    // Sort by filename to get chronological order
    jsonFiles.sort();

    for (const file of jsonFiles) {
      try {
        const partPath = join(partDir, file);
        const content = await readFile(partPath, "utf-8");
        const part = JSON.parse(content) as OpenCodeStoredPart;
        parts.push(part);
      } catch {
        // Skip unreadable parts
      }
    }
  } catch {
    // No parts directory
  }

  return parts;
}

/**
 * Get the text content of a message by loading its parts.
 */
async function getMessageText(
  storageDir: string,
  messageId: string,
): Promise<string | null> {
  const parts = await loadMessageParts(storageDir, messageId);

  for (const part of parts) {
    if (part.type === "text" && part.text) {
      return part.text;
    }
  }

  return null;
}

/**
 * Extract context usage from the last assistant message's tokens.
 *
 * @param storageDir - Base storage directory
 * @param sessionId - Session ID to extract usage from
 * @param model - Model ID for determining context window size
 */
async function extractContextUsage(
  storageDir: string,
  sessionId: string,
  model: string | undefined,
): Promise<ContextUsage | undefined> {
  const contextWindowSize = getModelContextWindow(model);
  const messageDir = join(storageDir, "message", sessionId);

  try {
    const messageFiles = await readdir(messageDir);
    const jsonFiles = messageFiles.filter((f) => f.endsWith(".json"));

    // Sort and reverse to get most recent first
    jsonFiles.sort().reverse();

    for (const file of jsonFiles) {
      try {
        const msgPath = join(messageDir, file);
        const content = await readFile(msgPath, "utf-8");
        const msg = JSON.parse(content) as OpenCodeMessage;

        if (msg.role === "assistant" && msg.tokens) {
          const inputTokens =
            (msg.tokens.input ?? 0) + (msg.tokens.cache?.read ?? 0);

          if (inputTokens === 0) continue;

          const percentage = Math.round(
            (inputTokens / contextWindowSize) * 100,
          );

          const result: ContextUsage = {
            inputTokens,
            percentage,
            contextWindow: contextWindowSize,
          };

          if (msg.tokens.output !== undefined && msg.tokens.output > 0) {
            result.outputTokens = msg.tokens.output;
          }
          if (
            msg.tokens.cache?.read !== undefined &&
            msg.tokens.cache.read > 0
          ) {
            result.cacheReadTokens = msg.tokens.cache.read;
          }

          return result;
        }
      } catch {
        // Skip unreadable messages
      }
    }
  } catch {
    // No messages
  }

  return undefined;
}
