import {
  parseOpenedFiles,
  getFilename as sharedGetFilename,
  PROJECT_BOSS_NEWS_TEXT,
  splitProjectBossNote,
  stripIdeMetadata,
} from "@yep-anywhere/shared";
import {
  type AskPointer,
  splitAskPointers,
} from "@yep-anywhere/shared/transcript/askPointers";
import { stripQueuedTurnMarkers } from "./queuedTurnMarkers";

/** ProjectBossService.heading, including older digests and roster notes. */
export function splitBossSessions(note: string) {
  const sessions: {
    preamble: string;
    sessionId: string;
    title: string;
    facts: string;
    event?: string;
    /** The questions `event` tells of. */
    pointers: AskPointer[];
    /** `path` lines name files for the boss to read. */
    lines: {
      text: string;
      update: boolean;
      path: boolean;
      pointers: AskPointer[];
    }[];
  }[] = [];
  const intro: string[] = [];
  for (const line of note.split("\n")) {
    const match = /^- (.+?) (\(session ([^(),\s]+)[^()]*\))(?:: (.*))?$/.exec(
      line,
    );
    if (match) {
      const event =
        match[4] === undefined ? undefined : splitAskPointers(match[4]);
      sessions.push({
        preamble: (sessions.length ? intro.slice(1) : intro).join("\n"),
        title: match[1]!,
        facts: match[2]!,
        sessionId: match[3]!,
        event: event?.text,
        pointers: event?.pointers ?? [],
        lines: [],
      });
      intro.length = 0;
      continue;
    }
    const session = sessions.at(-1);
    // compose() joins roster and news prompts with a blank line.
    if (!session || intro.length || !line) {
      intro.push(line);
      continue;
    }
    // A pending approval can take the headline ahead of a completion or ask.
    const update =
      /^ {2}(?:async ask:|User answered |(?:Task|Step) complete |done \((?:all|step)\)|\[YA-(?:ASK|DONE)\])/.test(
        line,
      );
    const path = /^ {2}(?:conversation|transcript): /.test(line);
    session.lines.push({ ...splitAskPointers(line), update, path });
  }
  return { trailing: intro.join("\n"), sessions };
}

/** Only summarize an unambiguous, single-worker completion. Keep the full
 * disclosure for a combined digest, especially when someone needs input. */
export function bossCompletion(note: string) {
  const rows = note.split("\n").filter((line) => line.startsWith("- "));
  if (rows.length !== 1 || /^ {2}(?!conversation: )/m.test(note)) return;
  const [session] = splitBossSessions(note).sessions;
  const match =
    /^(?:Task complete|(Step complete)|done \(all\)|(done \(step\))) [^—]*— /.exec(
      session?.event ?? "",
    );
  if (!session || !match || session.title.length > 120) return;
  const { title, sessionId } = session;
  return { title, sessionId, step: Boolean(match[1] ?? match[2]) };
}

/**
 * Uploaded file attachment metadata
 */
export interface UploadedFileInfo {
  originalName: string;
  size: string;
  mimeType: string;
  path: string;
  width?: number;
  height?: number;
  /** Optional direct preview URL for inline provider attachments (e.g. data: URLs) */
  previewUrl?: string;
}

function normalizeSizeLabel(size: string): string {
  const trimmed = size.trim();
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*([KMGT]?B)$/i);
  if (!match) {
    return trimmed;
  }

  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    return trimmed;
  }

  const unit = (match[2] ?? "").toUpperCase();
  if (unit === "B") {
    return `${Math.round(value)}\u202fb`;
  }
  if (unit === "KB") {
    return `${Math.round(value)}\u202fkb`;
  }
  return `${Math.round(value * 10) / 10}\u202f${unit[0]?.toLowerCase() ?? ""}b`;
}

/**
 * Parsed user prompt with metadata extracted
 */
export interface ParsedUserPrompt {
  /** The actual user message text (without metadata tags) */
  text: string;
  /** Full paths of files the user had open in their IDE */
  openedFiles: string[];
  /** Uploaded file attachments */
  uploadedFiles: UploadedFileInfo[];
  /** What YA told a boss session along with this message. */
  bossNote?: string;
}

/**
 * Extracts the filename from a full file path.
 * Re-exported from shared for backward compatibility.
 */
export const getFilename = sharedGetFilename;

/**
 * Parse the uploaded-files section from message content.
 * Supports markdown link lines and the older plain path format.
 */
function parseUploadedFiles(content: string): {
  textWithoutUploads: string;
  uploadedFiles: UploadedFileInfo[];
} {
  const uploadedFiles: UploadedFileInfo[] = [];

  // Match the uploaded-files section
  const markers = [
    "\n\nUser uploaded files in .attachments:\n",
    "\n\nUser uploaded files:\n",
  ];
  const markerIndex = markers
    .map((marker) => content.indexOf(marker))
    .filter((index) => index !== -1)
    .sort((a, b) => a - b)[0];

  if (markerIndex === undefined) {
    return { textWithoutUploads: content, uploadedFiles: [] };
  }

  const uploadMarker = markers.find((marker) =>
    content.startsWith(marker, markerIndex),
  );
  if (!uploadMarker) {
    return { textWithoutUploads: content, uploadedFiles: [] };
  }

  const textWithoutUploads = content.slice(0, markerIndex);
  const uploadSection = content.slice(markerIndex + uploadMarker.length);

  // Parse each line:
  // - [name](path) (size, mimetype)
  // - [name](path) (size, mimetype, WxH)
  // - filename (size, mimetype): path
  const markdownRegex =
    /^- \[(.+?)\]\((?:<(.+?)>|(.+?))\) \(([^,]+), ([^,()]+?)(?:, (\d+)x(\d+))?\)$/;
  const legacyRegex = /^- (.+?) \(([^,]+), ([^)]+)\): (.+)$/;
  for (const line of uploadSection.split("\n")) {
    const markdownMatch = line.match(markdownRegex);
    if (markdownMatch) {
      uploadedFiles.push({
        originalName: markdownMatch[1] ?? "",
        path: markdownMatch[2] ?? markdownMatch[3] ?? "",
        size: normalizeSizeLabel(markdownMatch[4] ?? ""),
        mimeType: markdownMatch[5] ?? "",
        width: markdownMatch[6] ? Number(markdownMatch[6]) : undefined,
        height: markdownMatch[7] ? Number(markdownMatch[7]) : undefined,
      });
      continue;
    }
    const legacyMatch = line.match(legacyRegex);
    if (legacyMatch) {
      uploadedFiles.push({
        originalName: legacyMatch[1] ?? "",
        size: normalizeSizeLabel(legacyMatch[2] ?? ""),
        mimeType: legacyMatch[3] ?? "",
        path: legacyMatch[4] ?? "",
      });
    }
  }

  return { textWithoutUploads, uploadedFiles };
}

/**
 * Parses user prompt content, extracting ide_opened_file metadata tags
 * and "User uploaded files:" sections.
 * Returns the cleaned text, list of opened file paths, and uploaded files.
 *
 * Also handles <ide_selection> tags by stripping them from the text.
 */
export function parseUserPrompt(content: string): ParsedUserPrompt {
  // Server-injected queued-turn markers (compose anchors, turn timestamps)
  // are provider-facing, not part of the typed prompt; hide them from
  // display and search.
  const withoutMarkers = stripQueuedTurnMarkers(content);
  // First extract uploaded files section
  const { textWithoutUploads, uploadedFiles } =
    parseUploadedFiles(withoutMarkers);

  const { note: bossNote } = splitProjectBossNote(textWithoutUploads);
  const text = stripIdeMetadata(textWithoutUploads);

  return {
    // YA's own news to a boss is shown as the note alone, not as typed text.
    text: bossNote && text === PROJECT_BOSS_NEWS_TEXT ? "" : text,
    openedFiles: parseOpenedFiles(textWithoutUploads),
    uploadedFiles,
    bossNote,
  };
}
