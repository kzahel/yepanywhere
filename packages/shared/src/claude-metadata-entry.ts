/**
 * Structural guards for Claude Code transcript metadata records: entries
 * that carry session bookkeeping and never render as conversation rows.
 */

import { hasStringFields, isRecord } from "./plain-record.js";

export function isClaudeMetadataEntry(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case "session-owner":
      return hasStringFields(
        value,
        "sessionId",
        "accountUuid",
        "organizationUuid",
      );
    case "tools-used":
      return (
        typeof value.sessionId === "string" &&
        Array.isArray(value.tools) &&
        value.tools.every((tool) => typeof tool === "string")
      );
    case "api-request":
      return hasStringFields(
        value,
        "sessionId",
        "id",
        "timestamp",
        "shapeHash",
      );
    case "api-request-shape":
      return hasStringFields(value, "sessionId", "shapeHash", "timestamp");
    case "api-request-blob":
      return hasStringFields(value, "sessionId", "hash");
    case "api-request-route":
      return hasStringFields(value, "sessionId", "provider");
    case "data-flow-records":
      return (
        typeof value.sessionId === "string" && Array.isArray(value.records)
      );
    case "file-history-delta":
      return hasStringFields(
        value,
        "messageId",
        "snapshotMessageId",
        "trackingPath",
        "timestamp",
      );
    case "fork-context-ref":
      return (
        hasStringFields(
          value,
          "agentId",
          "parentSessionId",
          "parentLastUuid",
        ) && typeof value.contextLength === "number"
      );
    case "derived-from":
      return (
        typeof value.sessionId === "string" && Array.isArray(value.sessions)
      );
    case "custom-title":
      return hasStringFields(value, "sessionId", "customTitle");
    case "ai-title":
      return hasStringFields(value, "sessionId", "aiTitle");
    case "last-prompt":
      return (
        typeof value.sessionId === "string" &&
        (typeof value.lastPrompt === "string" ||
          typeof value.leafUuid === "string")
      );
    case "permission-mode":
      return hasStringFields(value, "sessionId", "permissionMode");
    case "task-summary":
      return hasStringFields(value, "sessionId", "summary", "timestamp");
    case "tag":
      return hasStringFields(value, "sessionId", "tag");
    case "agent-name":
      return hasStringFields(value, "sessionId", "agentName");
    case "agent-color":
      return hasStringFields(value, "sessionId", "agentColor");
    case "agent-setting":
      return hasStringFields(value, "sessionId", "agentSetting");
    case "pr-link":
      return (
        hasStringFields(
          value,
          "sessionId",
          "prUrl",
          "prRepository",
          "timestamp",
        ) && typeof value.prNumber === "number"
      );
    case "mode":
      return (
        typeof value.sessionId === "string" &&
        (value.mode === "coordinator" || value.mode === "normal")
      );
    case "worktree-state":
      return (
        typeof value.sessionId === "string" &&
        (value.worktreeSession === null || isRecord(value.worktreeSession))
      );
    case "content-replacement":
      return (
        typeof value.sessionId === "string" && Array.isArray(value.replacements)
      );
    case "attribution-snapshot":
      return (
        hasStringFields(value, "messageId", "surface") &&
        isRecord(value.fileStates)
      );
    case "speculation-accept":
      return (
        typeof value.timestamp === "string" &&
        typeof value.timeSavedMs === "number" &&
        Number.isFinite(value.timeSavedMs)
      );
    case "marble-origami-commit":
      return hasStringFields(
        value,
        "sessionId",
        "collapseId",
        "summaryUuid",
        "summaryContent",
        "summary",
        "firstArchivedUuid",
        "lastArchivedUuid",
      );
    case "marble-origami-snapshot":
      return (
        typeof value.sessionId === "string" &&
        Array.isArray(value.staged) &&
        typeof value.armed === "boolean" &&
        typeof value.lastSpawnTokens === "number"
      );
    case "atis-latch":
      return hasStringFields(value, "sessionId", "atis");
    case "cost-state":
      return (
        typeof value.sessionId === "string" &&
        typeof value.totalCostUSD === "number" &&
        typeof value.totalAPIDuration === "number" &&
        typeof value.totalAPIDurationWithoutRetries === "number" &&
        typeof value.totalToolDuration === "number" &&
        typeof value.totalLinesAdded === "number" &&
        typeof value.totalLinesRemoved === "number" &&
        typeof value.totalDuration === "number" &&
        typeof value.startTime === "number" &&
        isRecord(value.modelUsage) &&
        typeof value.hasUnknownModelCost === "boolean"
      );
    default:
      return false;
  }
}
