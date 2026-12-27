import {
  type ProviderName,
  type UploadedFile,
  agentHarness,
} from "@yep-anywhere/shared";
import type { Process } from "../supervisor/Process.js";
import type { Session } from "../supervisor/types.js";
import {
  RESTART_HANDOFF_MAX_CHARS,
  compactRestartLine,
  truncateForRestart,
} from "./session-restart-transcript.js";

const RESTART_HANDOFF_QUEUED_MAX_CHARS = 4_000;

export function parseRestartHandoffText(
  value: unknown,
): { handoffText?: string } | { error: string } {
  if (value === undefined) return { handoffText: undefined };
  if (typeof value !== "string") {
    return { error: "handoffText must be a string" };
  }
  if (value.length > RESTART_HANDOFF_MAX_CHARS) {
    return {
      error: `handoffText must be at most ${RESTART_HANDOFF_MAX_CHARS} characters`,
    };
  }
  return { handoffText: value };
}

function formatRestartBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}\u202fb`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}\u202fkb`;
  if (bytes < 1024 * 1024 * 1024)
    return `${Math.round((bytes / (1024 * 1024)) * 10) / 10}\u202fmb`;
  return `${Math.round((bytes / (1024 * 1024 * 1024)) * 10) / 10}\u202fgb`;
}

function formatRestartQueuedMessage(
  message: {
    tempId?: string;
    content: string;
    timestamp: string;
    attachments?: UploadedFile[];
    attachmentCount?: number;
  },
  index: number,
): string {
  const attachmentLines =
    message.attachments?.length && message.attachments.length > 0
      ? `\n\nUser uploaded files:\n${message.attachments
          .map(
            (file) =>
              `- [${file.originalName.replaceAll("[", "\\[").replaceAll("]", "\\]")}](<${file.path}>) (${formatRestartBytes(file.size)}, ${file.mimeType}${file.width && file.height ? `, ${file.width}x${file.height}` : ""})`,
          )
          .join("\n")}`
      : message.attachmentCount && message.attachmentCount > 0
        ? `\nAttachments queued: ${message.attachmentCount}`
        : "";
  const tempIdLine = message.tempId ? `\nTemp ID: ${message.tempId}` : "";
  return `### queued user ${index + 1}\n\n${truncateForRestart(
    message.content.trim() || "[empty queued turn]",
    RESTART_HANDOFF_QUEUED_MAX_CHARS,
  )}${attachmentLines}${tempIdLine}`;
}

type RestartQueuedMessage = {
  tempId?: string;
  content: string;
  timestamp: string;
  attachments?: UploadedFile[];
  attachmentCount?: number;
};

function getRestartQueuedMessages(
  process: Process | undefined,
): RestartQueuedMessage[] {
  return process?.getDeferredQueueSummary?.() ?? [];
}

export function buildRestartHandoff(params: {
  handoffTitle: string;
  sourceSession: Session;
  sourceProvider?: ProviderName;
  sourceModel?: string;
  sourceProcess?: Process;
  sourceUrl?: string;
  sourceTranscriptPath?: string;
  sourceTranscriptHost?: string;
  projectPath: string;
  /** The folder the source worked in, when only `projectPath` is left. */
  deletedWorktreePath?: string;
  omittedCount: number;
  transcript: string;
  /**
   * Why the successor exists. A restart continues the source's work; a
   * cold-session redirect carries a new user message that may be unrelated
   * to it (topics/limited-users.md § Freshness).
   */
  purpose?: "restart" | "cold-session";
}): string {
  const {
    handoffTitle,
    sourceSession,
    sourceProvider,
    sourceModel,
    sourceProcess,
    sourceUrl,
    sourceTranscriptPath,
    sourceTranscriptHost,
    projectPath,
    omittedCount,
    transcript,
  } = params;
  const urlLine = formatRestartSourceUrl(sourceUrl);
  const transcriptPathLine = formatRestartTranscriptPath({
    path: sourceTranscriptPath,
    host: sourceTranscriptHost,
  });
  const sessionTurnLine = formatRestartSessionTurnHint({
    provider: sourceProvider ?? sourceSession.provider,
    sessionId: sourceSession.id,
  });
  const transcriptBlock = [
    omittedCount > 0
      ? `_${omittedCount} older rendered messages were omitted to keep this handoff bounded._`
      : undefined,
    transcript || "[No textual transcript was available.]",
  ]
    .filter((part): part is string => part !== undefined)
    .join("\n\n");
  const queuedMessages = getRestartQueuedMessages(sourceProcess);
  const queuedSection =
    queuedMessages.length > 0
      ? [
          "## Queued User Turns (Not Yet Processed)",
          "",
          "These user turns were accepted by YA's deferred queue after the source transcript. No agent response in the source session has processed them yet.",
          "",
          queuedMessages.map(formatRestartQueuedMessage).join("\n\n"),
        ].join("\n")
      : undefined;

  const intro =
    params.purpose === "cold-session"
      ? [
          "Yep Anywhere is starting this as a fresh agent session because the user sent a new message to an earlier session that had been idle too long to resume cheaply.",
          "The user's new message is at the end, under **New Message**. It may be a new, independent request: answer it on its own terms, and use the earlier session below only when the message refers to something it explains. Do not resume or repeat the earlier session's work unless the new message asks for that.",
        ]
      : [
          "Yep Anywhere is starting this as a fresh agent session because the previous process became unhealthy or was manually restarted.",
          "Treat the transcript below as context, not as a new request to repeat. Prefer any provider-native compact summary when present, then use the recent user turns and summarized activity to continue the user's latest unresolved work after checking the live repository state.",
        ];

  return [
    `# ${handoffTitle}`,
    "",
    ...intro,
    "",
    "## Source Session",
    "",
    `- Session ID: ${sourceSession.id}`,
    urlLine,
    `- Project path: ${projectPath}`,
    params.deletedWorktreePath
      ? `- Source worktree (deleted, so its files and uncommitted changes are not here): ${compactRestartLine(params.deletedWorktreePath, 400)}`
      : undefined,
    `- Provider: ${sourceProvider ?? sourceSession.provider}`,
    `- Model: ${sourceModel ?? sourceSession.model ?? "unknown"}`,
    transcriptPathLine,
    sessionTurnLine,
    "",
    transcriptBlock,
    queuedSection,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

// Keep the resumable source URL to one http(s) token so it cannot inject lines.
function formatRestartSourceUrl(url: string | undefined): string | undefined {
  const trimmed = (url ?? "").trim().split(/\s/)[0] ?? "";
  if (!/^https?:\/\//i.test(trimmed)) {
    return undefined;
  }
  return `- URL: ${compactRestartLine(trimmed, 400)}`;
}

function formatRestartTranscriptPath(params: {
  path: string | undefined;
  host?: string;
}): string | undefined {
  const trimmed = (params.path ?? "").trim().split(/[\r\n]/)[0] ?? "";
  if (!trimmed) {
    return undefined;
  }
  const host = compactRestartLine(params.host?.trim() || "YA server", 160);
  return `- Full transcript on ${host} (read or grep there for detail beyond this summary): ${compactRestartLine(
    trimmed,
    400,
  )}`;
}

// A claude/codex source session can answer one more turn in place through the
// optional session-turn helper (YA provider-host protocol; the incumbent
// worker keeps ownership, so no second writer or transcript fork). Offer that
// alongside the transcript path; other providers have no helper harness.
function formatRestartSessionTurnHint(params: {
  provider: string | undefined;
  sessionId: string;
}): string | undefined {
  const harness = agentHarness(params.provider ?? "");
  if (harness !== "claude" && harness !== "codex") {
    return undefined;
  }
  return `- Ask the source session itself (non-forking; needs the optional session-turn helper on PATH): echo '<question>' | session-turn ${harness} ${compactRestartLine(params.sessionId, 200)}`;
}
