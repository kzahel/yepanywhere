import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { extname, isAbsolute, normalize, resolve } from "node:path";
import {
  detectFilePaths,
  fromUrlProjectId,
  parseLineColumn,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { MediaGalleryItem } from "@yep-anywhere/shared/media-gallery";
import MarkdownIt from "markdown-it";
import { LOCAL_MEDIA_CONTENT_TYPES } from "../routes/local-resource-policy.js";
import { grokEventUuid } from "../sdk/providers/grok-message-identity.js";
import {
  antigravityResultText,
  antigravityStepMessageId,
  antigravityStepToolId,
} from "../sessions/antigravity-log-projection.js";
import { normalizeAntigravityLogToolCall } from "../sessions/antigravity-tool-calls.js";
import { parseAntigravityUserRequest } from "../sessions/antigravity-user-request.js";
import { piMessageId } from "../sessions/pi-transcript.js";
import { expandHomePath } from "../utils/expandHomePath.js";
import {
  TOOL_RESULT_MEDIA_CANDIDATES,
  type ToolResultMediaCandidateCarrier,
} from "./inlineImageData.js";
import type {
  GallerySession,
  MediaIndexItem,
  MediaSourceLocator,
} from "./MediaIndexStore.js";
import {
  mediaIdFor,
  validateMedia,
  type ValidatedMedia,
  type ToolResultMediaStore,
} from "./ToolResultMediaStore.js";

const MAX_INLINE_BYTES = 24 * 1024 * 1024;
export const MAX_MEDIA_RECORD_BYTES = 36 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
const DATA_URL = /data:(?:image|video)\/[a-z\d.+-]+;base64,[a-z\d+/_=-]+/gi;
const MEDIA_SUFFIX = new RegExp(
  `\\.(?:${Object.keys(LOCAL_MEDIA_CONTENT_TYPES)
    .filter(
      (extension) =>
        !LOCAL_MEDIA_CONTENT_TYPES[extension]?.startsWith("audio/"),
    )
    .map((extension) => extension.slice(1))
    .join("|")})`,
  "i",
);
const markdown = new MarkdownIt({ html: false, linkify: true });

type ObjectRecord = Record<string, unknown>;
type ToolPaths = Map<string, { path: string; name: string }>;

export interface AntigravityMediaState {
  conversationId: string;
  planner?: { step: number; calls: number };
}

interface NativeMediaContext {
  locator?: MediaSourceLocator;
  timestampMs: number;
  messageId: string;
}

interface MediaCandidate {
  path?: string;
  url?: string;
  label?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  byteLength?: number;
  mediaId?: string;
  callId?: string;
}

type Reference = Pick<
  MediaGalleryItem,
  | "label"
  | "mimeType"
  | "width"
  | "height"
  | "byteLength"
  | "filePath"
  | "mediaId"
  | "sourceKind"
  | "role"
> & {
  anchor?: string;
  locator?: MediaSourceLocator;
  inlineHash?: string;
};

function object(value: unknown): ObjectRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectRecord)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function smallString(value: unknown): string | undefined {
  const text = string(value);
  return text && text.length <= MAX_PATH_LENGTH ? text : undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function timestamp(value: unknown, fallback: number): number {
  const parsed =
    typeof value === "number"
      ? Math.abs(value) >= 1e12
        ? value
        : value * 1000
      : Date.parse(string(value) ?? "");
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function filename(path: string): string {
  return path.split(/[\\/]/).at(-1) || "Media";
}

function pathMime(path: string): string | undefined {
  const mime = LOCAL_MEDIA_CONTENT_TYPES[extname(path).toLowerCase()];
  return mime && !mime.startsWith("audio/") ? mime : undefined;
}

function mediaPath(raw: string, projectPath: string): string | undefined {
  if (raw.length > MAX_PATH_LENGTH || raw.includes("\0")) return undefined;
  const winDrive = /^[a-z]:[\\/]/i.test(raw);
  if (
    raw.startsWith("//") ||
    raw.startsWith("\\\\") ||
    (!winDrive && /^[a-z][a-z\d+.-]*:/i.test(raw))
  )
    return undefined;
  const expanded = expandHomePath(raw);
  if (winDrive && process.platform !== "win32") return undefined;
  return isAbsolute(expanded)
    ? normalize(expanded)
    : resolve(projectPath, expanded);
}

export type LocatedMedia =
  | ValidatedMedia
  | (Omit<ValidatedMedia, "mimeType" | "extension"> & {
      mimeType: "video/webm";
      extension: "webm";
    });

function decodeInline(url: string): LocatedMedia | undefined {
  const comma = url.indexOf(",");
  if (
    comma < 0 ||
    url.length - comma > Math.ceil((MAX_INLINE_BYTES * 4) / 3) + 4
  )
    return undefined;
  const bytes = Buffer.from(url.slice(comma + 1), "base64");
  if (bytes.length > MAX_INLINE_BYTES) return undefined;
  const detected = validateMedia(bytes);
  if (detected) return detected;
  // Matroska and WebM share an EBML header. The explicit WebM doc type
  // differentiates native tool video from other containers.
  if (
    bytes.length >= 16 &&
    bytes.readUInt32BE(0) === 0x1a45dfa3 &&
    bytes
      .subarray(0, 256)
      .includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))
  ) {
    return {
      bytes,
      contentHash: sha256(bytes),
      mimeType: "video/webm",
      extension: "webm",
      width: undefined,
      height: undefined,
    };
  }
  return undefined;
}

function encodedCandidate(record: ObjectRecord): MediaCandidate | undefined {
  const source = object(record.source);
  const file = object(record.file);
  const mime = string(
    source?.media_type ??
      file?.type ??
      record.mimeType ??
      record.mime_type ??
      record.media_type,
  );
  const url = string(
    record.image_url ??
      record.video_url ??
      record.dataUrl ??
      object(record.imageUrl)?.url ??
      object(record.image_url)?.url ??
      (record.type === "image" || record.type === "video"
        ? record.url
        : undefined),
  );
  const data = string(
    source?.data ?? file?.base64 ?? record.base64 ?? record.data,
  );
  const encoded = url?.startsWith("data:")
    ? url
    : data && mime && /^(?:image|video)\/[a-z\d.+*-]+$/i.test(mime)
      ? `data:${mime};base64,${data}`
      : undefined;
  if (!encoded || !/^data:(?:image|video)\/[a-z\d.+*-]+;base64,/i.test(encoded))
    return undefined;
  return {
    url: encoded,
    label: smallString(record.filename ?? file?.filename),
  };
}

/** Traverse result bodies only. Text in a normal turn is handled as Markdown. */
function resultCandidates(
  value: unknown,
  out: MediaCandidate[],
  depth = 0,
): void {
  if (depth > 12 || out.length >= 64) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[{[]/.test(trimmed)) {
      try {
        resultCandidates(JSON.parse(trimmed), out, depth + 1);
        return;
      } catch {
        // Plain tool output can start with a brace.
      }
    }
    if (/data:(?:image|video)\//i.test(value)) {
      for (const match of value.matchAll(DATA_URL)) {
        out.push({ url: match[0] });
        if (out.length >= 64) break;
      }
    } else if (
      trimmed.length <= MAX_PATH_LENGTH &&
      pathMime(trimmed) &&
      /^(?:[.~]?[\\/]|[a-z]:[\\/]|[^\s]+[\\/])/i.test(trimmed)
    ) {
      out.push({ path: trimmed });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      if (out.length >= 64) break;
      resultCandidates(part, out, depth + 1);
    }
    return;
  }
  const record = object(value);
  if (!record) return;
  const encoded = encodedCandidate(record);
  if (encoded) {
    out.push(encoded);
    return;
  }
  const path = smallString(
    record.path ??
      record.file_path ??
      record.filePath ??
      record.originalPath ??
      record.image_url ??
      record.video_url ??
      object(record.file)?.path,
  );
  if (path && pathMime(path))
    out.push({ path, label: smallString(record.filename) });
  for (const [key, part] of Object.entries(record)) {
    if (out.length >= 64) break;
    if (
      ![
        "path",
        "file_path",
        "filePath",
        "originalPath",
        "filename",
        "image_url",
        "video_url",
        "arguments",
        "input",
      ].includes(key)
    )
      resultCandidates(part, out, depth + 1);
  }
}

function rememberTool(
  tools: ToolPaths,
  id: unknown,
  name: unknown,
  input: unknown,
) {
  const callId = smallString(id);
  const tool = smallString(name)?.toLowerCase();
  if (
    !callId ||
    !tool ||
    !/^(?:read(?:_file)?|view_?image|imageview|view_?(?:video|file))$/.test(
      tool,
    )
  )
    return;
  let args = object(input);
  if (
    !args &&
    typeof input === "string" &&
    input.length <= MAX_PATH_LENGTH * 2
  ) {
    try {
      args = object(JSON.parse(input));
    } catch {
      return;
    }
  }
  const path = smallString(
    args?.file_path ?? args?.path ?? args?.filePath ?? args?.Path,
  );
  if (!path || !pathMime(path)) return;
  tools.set(callId, { path, name: tool });
  if (tools.size > 32) tools.delete(tools.keys().next().value!);
}

function userMedia(
  content: unknown,
  attachments: unknown,
  add: (candidate: MediaCandidate) => void,
) {
  if (Array.isArray(attachments))
    for (const raw of attachments) {
      const file = object(raw);
      const path = smallString(file?.path ?? file?.filePath ?? file?.file_path);
      if (!path) continue;
      add({
        path,
        label: smallString(file?.originalName ?? file?.filename),
        mimeType: smallString(file?.mimeType ?? file?.mime_type),
        byteLength: positive(file?.size),
        width: positive(file?.width),
        height: positive(file?.height),
      });
    }
  if (Array.isArray(content))
    for (const raw of content) {
      const block = object(raw);
      if (
        !block ||
        !["image", "input_image", "video", "input_video"].includes(
          String(block.type),
        )
      )
        continue;
      const candidate = encodedCandidate(block);
      if (candidate) add(candidate);
      else {
        const path = smallString(
          block.file_path ?? block.path ?? block.image_url ?? block.video_url,
        );
        if (path) add({ path });
      }
    }
}

type AddMarkdownMedia = (
  candidate: MediaCandidate,
  kind: "attachment" | "markdown_path",
) => void;

/**
 * YA's formatted upload references carry the media MIME and optional
 * dimensions on the same line. Keep the user label even after a restart.
 */
function uploadedFileMedia(text: string, add: AddMarkdownMedia): Set<string> {
  const paths = new Set<string>();
  for (const match of text.matchAll(
    /^- \[((?:\\.|[^\]\n])+)\]\(<([^>\n]+)>\) \([^,\n]+, ((?:image|video)\/[a-z\d.+-]+)(?:, (\d+)x(\d+))?\)$/gim,
  )) {
    if (
      !match[2] ||
      !text.slice(0, match.index).includes("User uploaded files:\n")
    )
      continue;
    paths.add(match[2]);
    add(
      {
        path: match[2],
        label: match[1]?.replace(/\\([[\]])/g, "$1"),
        mimeType: match[3],
        width: positive(Number(match[4])),
        height: positive(Number(match[5])),
      },
      "attachment",
    );
  }
  return paths;
}

/** Media paths a text or code span names. */
function textMediaPaths(content: string, code: boolean): string[] {
  if (
    code &&
    pathMime(content) &&
    /^(?:[.~]?[\\/]|[a-z]:[\\/]|[^\s]+[\\/])/i.test(content)
  )
    return [content];
  return detectFilePaths(
    content,
    (match) => !!pathMime(parseLineColumn(match).path),
  )
    .map(({ filePath }) => filePath)
    .filter((path) => pathMime(path));
}

/** The path of a link or image destination, without its query or fragment. */
function destinationPath(
  destination: string | number | null,
): string | undefined {
  if (typeof destination !== "string" || !destination) return undefined;
  try {
    return decodeURIComponent(destination.split(/[?#]/, 1)[0] ?? "");
  } catch {
    return undefined;
  }
}

function markdownMedia(
  text: string,
  role: "user" | "assistant",
  add: AddMarkdownMedia,
) {
  if (!MEDIA_SUFFIX.test(text)) return;
  const attachmentPaths =
    role === "user" ? uploadedFileMedia(text, add) : new Set<string>();
  for (const token of markdown.parse(text, {})) {
    const children = token.children ?? [];
    let insideLink = false;
    for (const [index, child] of children.entries()) {
      if (child.type === "link_open") insideLink = true;
      if (child.type === "link_close") insideLink = false;
      if (
        !insideLink &&
        (child.type === "text" || child.type === "code_inline")
      ) {
        const paths = textMediaPaths(
          child.content,
          child.type === "code_inline",
        );
        for (const path of paths)
          if (!attachmentPaths.has(path)) add({ path }, "markdown_path");
      }
      const image = child.type === "image";
      if (!image && child.type !== "link_open") continue;
      const path = destinationPath(child.attrGet(image ? "src" : "href"));
      if (!path || !pathMime(path) || attachmentPaths.has(path)) continue;
      const label = image ? child.content : children[index + 1]?.content;
      add({ path, label: smallString(label) }, "markdown_path");
    }
  }
}

function collectReferences(
  record: ObjectRecord,
  session: GallerySession,
  context: NativeMediaContext,
  tools: ToolPaths,
  projectPath = fromUrlProjectId(session.projectId as UrlProjectId),
  transient?: ToolResultMediaStore,
): MediaIndexItem[] {
  const items = new Map<string, MediaIndexItem>();
  const write = (ref: Reference) => {
    const dedupKey = ref.inlineHash
      ? `content:${ref.inlineHash}`
      : ref.filePath
        ? `path:${ref.filePath}`
        : `handle:${ref.mediaId}`;
    const messageId = context.messageId;
    const id = sha256(
      JSON.stringify([
        session.sessionId,
        session.provider,
        ref.sourceKind,
        ref.anchor ?? messageId,
        ref.anchor
          ? undefined
          : ref.inlineHash
            ? dedupKey
            : (ref.mediaId ?? dedupKey),
      ]),
    );
    const { locator, inlineHash: _hash, anchor: _anchor, ...fields } = ref;
    items.set(id, {
      id,
      sessionId: session.sessionId,
      projectId: session.projectId,
      provider: session.provider,
      timestampMs: context.timestampMs,
      mediaKind: ref.mimeType.startsWith("video/") ? "video" : "image",
      messageId,
      dedupKey,
      ...fields,
      sourceLocator: locator ?? context.locator,
    });
  };
  const add = (
    candidate: MediaCandidate,
    sourceKind: MediaGalleryItem["sourceKind"],
    role: MediaGalleryItem["role"],
    index = 0,
  ) => {
    const path = candidate.path
      ? mediaPath(candidate.path, projectPath)
      : undefined;
    const inline =
      candidate.url && (context.locator || transient)
        ? decodeInline(candidate.url)
        : undefined;
    const mime =
      inline?.mimeType ??
      (path ? pathMime(path) : undefined) ??
      candidate.mimeType;
    if (!mime || !/^(?:image|video)\/[a-z\d.+-]+$/i.test(mime)) return;
    const callId = candidate.callId;
    const anchor = callId ? `${callId}:${index}` : undefined;
    const coordinate = {
      provider: session.provider,
      projectId: session.projectId as UrlProjectId,
      sessionId: session.sessionId,
      toolCallId: callId ?? `gallery:${context.messageId}`,
      mediaIndex: index,
    };
    const mediaId =
      candidate.mediaId ??
      (inline &&
        (context.locator
          ? mediaIdFor({ ...coordinate, contentHash: inline.contentHash })
          : inline.mimeType !== "video/webm"
            ? transient?.retainGalleryInline(coordinate, inline)
            : undefined));
    if (!path && !mediaId && !(inline && context.locator)) return;
    write({
      sourceKind,
      role,
      mimeType: mime,
      filePath: path,
      mediaId,
      anchor,
      label:
        candidate.label ??
        (path
          ? filename(path)
          : `Media ${index + 1}${inline ? `.${inline.extension}` : ""}`),
      width: inline?.width ?? candidate.width,
      height: inline?.height ?? candidate.height,
      byteLength: inline?.bytes.length ?? candidate.byteLength,
      inlineHash: inline?.contentHash,
      locator:
        inline && context.locator
          ? {
              ...context.locator,
              inline: {
                toolCallId: callId,
                index,
                contentHash: inline.contentHash,
              },
            }
          : context.locator,
    });
  };

  const message = object(record.message);
  const content = message?.content ?? record.content;
  const blocks = Array.isArray(content)
    ? content.map(object).filter((block) => block !== undefined)
    : [];
  const role = message?.role ?? record.role ?? record.type;
  const results = blocks.filter((block) => block.type === "tool_result");
  const attachedCandidates =
    (record as ToolResultMediaCandidateCarrier)[TOOL_RESULT_MEDIA_CANDIDATES] ??
    [];
  const stored = Array.isArray(record.toolResultMedia)
    ? record.toolResultMedia.map(object)
    : [];
  const callIds = new Set(
    stored
      .filter((media) => media?.state === "stored")
      .map((media) => media?.toolCallId),
  );
  for (const block of blocks)
    if (block.type === "tool_use")
      rememberTool(tools, block.id, block.name, block.input);

  const storedCounts = new Map<unknown, number>();
  for (const media of stored) {
    const index = storedCounts.get(media?.toolCallId) ?? 0;
    storedCounts.set(media?.toolCallId, index + 1);
    if (media?.state !== "stored") continue;
    add(
      {
        mediaId: smallString(media.id),
        callId: smallString(media.toolCallId),
        mimeType: smallString(media.mimeType),
        label: smallString(media.filename),
        // The list reaches readers of the session who may not read its files.
        ...(media.fileBacked
          ? {}
          : {
              width: positive(media.width),
              height: positive(media.height),
              byteLength: positive(media.byteLength),
            }),
      },
      "tool_result",
      "tool",
      index,
    );
  }
  for (const [index, block] of results.entries()) {
    const callId = smallString(block.tool_use_id);
    const tool = callId ? tools.get(callId) : undefined;
    if (callId) tools.delete(callId);
    if (block.is_error || callIds.has(callId)) continue;
    const candidates: MediaCandidate[] =
      index === 0
        ? attachedCandidates.map((candidate) => ({
            url: candidate.dataUrl,
            path: candidate.originalPath,
            label: candidate.filename,
          }))
        : [];
    if (index === 0) resultCandidates(record.toolUseResult, candidates);
    resultCandidates(block.content, candidates);
    if (!candidates.length && tool) candidates.push({ path: tool.path });
    for (const [mediaIndex, candidate] of uniqueCandidates(
      candidates,
    ).entries()) {
      add(
        {
          ...candidate,
          callId,
          label: candidate.label ?? (tool ? filename(tool.path) : undefined),
        },
        "tool_result",
        "tool",
        mediaIndex,
      );
    }
  }
  if (role === "user" || role === "assistant") {
    if (role === "user" && !results.length) {
      const candidates: MediaCandidate[] = [];
      userMedia(
        content,
        record.attachments ?? message?.attachments,
        (candidate) => candidates.push(candidate),
      );
      for (const [index, candidate] of uniqueCandidates(candidates).entries())
        add(candidate, "attachment", role, index);
    }
    const texts =
      typeof content === "string"
        ? [content]
        : blocks.flatMap((block) =>
            ["text", "input_text", "output_text"].includes(
              String(block.type),
            ) && typeof block.text === "string"
              ? [block.text]
              : [],
          );
    for (const text of texts)
      markdownMedia(text, role, (candidate, kind) =>
        add(candidate, kind, role),
      );
  }
  return [...items.values()];
}

function uniqueCandidates(candidates: MediaCandidate[]): MediaCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = candidate.url ?? candidate.path;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function piMessage(record: ObjectRecord): ObjectRecord | undefined {
  const nodeId = smallString(record.id);
  const message = object(record.message);
  if (!nodeId || !message) return;
  const uuid = piMessageId(nodeId, message);
  const common = { uuid, timestamp: record.timestamp ?? message.timestamp };
  switch (message.role) {
    case "user":
      return { ...common, role: message.role, content: message.content };
    case "assistant":
      return {
        ...common,
        role: message.role,
        content: Array.isArray(message.content)
          ? message.content.map((part: unknown) => {
              const block = object(part);
              return block?.type === "toolCall"
                ? {
                    type: "tool_use",
                    id: block.id,
                    name: block.name,
                    input: block.arguments,
                  }
                : part;
            })
          : message.content,
      };
    case "toolResult": {
      const toolCallId = String(message.toolCallId ?? "");
      return {
        ...common,
        content: [
          {
            type: "tool_result",
            tool_use_id: toolCallId,
            content: message.content,
            is_error: message.isError,
          },
        ],
      };
    }
    default:
      return undefined;
  }
}

function antigravityToolResult(
  record: ObjectRecord,
  toolId: string,
): ObjectRecord {
  const text =
    typeof record.content === "string"
      ? antigravityResultText(record.content).trim()
      : "";
  const inline =
    /^data:(?:image|video)\/[a-z\d.+-]+;base64,[a-z\d+/_=-]+$/i.test(text)
      ? text
      : undefined;
  return {
    uuid: `${toolId}:result`,
    timestamp: record.created_at,
    content: [
      {
        type: "tool_result",
        tool_use_id: toolId,
        content: [record.media, inline],
        is_error: record.status === "ERROR" || record.status === "CANCELED",
      },
    ],
  };
}

function antigravityMessage(
  record: ObjectRecord,
  state: AntigravityMediaState,
): ObjectRecord | undefined {
  const step = record.step_index;
  if (typeof step !== "number" || !Number.isSafeInteger(step) || step < 0)
    return;
  const { conversationId, planner } = state;
  if (record.type === "GENERIC") {
    if (!planner) return;
    const index = step - planner.step - 1;
    if (index < 0 || index >= planner.calls) return;
    if (index === planner.calls - 1) state.planner = undefined;
    return antigravityToolResult(
      record,
      antigravityStepToolId(conversationId, planner.step, index),
    );
  }

  state.planner = undefined;
  const timestamp = record.created_at;
  const text = string(record.content);
  switch (record.type) {
    case "USER_INPUT":
      return {
        uuid: antigravityStepMessageId(conversationId, step),
        timestamp,
        role: "user",
        content: text
          ? (parseAntigravityUserRequest(text)?.text ?? text)
          : undefined,
        attachments: record.attachments,
      };
    case "PLANNER_RESPONSE": {
      const content: ObjectRecord[] = text ? [{ type: "text", text }] : [];
      if (Array.isArray(record.tool_calls) && record.tool_calls.length) {
        state.planner = { step, calls: record.tool_calls.length };
        for (const [index, raw] of record.tool_calls.entries()) {
          const call = object(raw);
          const name = smallString(call?.name);
          const args = object(call?.args);
          if (!name || !args) continue;
          content.push({
            type: "tool_use",
            id: antigravityStepToolId(conversationId, step, index),
            ...normalizeAntigravityLogToolCall(name, args),
          });
        }
      }
      return {
        uuid: antigravityStepMessageId(conversationId, step, "text"),
        timestamp,
        role: "assistant",
        content,
      };
    }
    default:
      return undefined;
  }
}

function nativeMessage(
  raw: unknown,
  locator: MediaSourceLocator,
  ordinal?: boolean,
  antigravity?: AntigravityMediaState,
): ObjectRecord | undefined {
  const record = object(raw);
  if (!record) return undefined;
  if (record.type === "message") return piMessage(record);
  if (antigravity) return antigravityMessage(record, antigravity);
  // A byte locator already carries the tool identity from its planner.
  if (
    record.type === "GENERIC" &&
    record.step_index !== undefined &&
    locator.inline?.toolCallId
  )
    return antigravityToolResult(record, locator.inline.toolCallId);
  const payload = object(record.payload);
  if (record.type === "response_item" && payload) {
    const callId = smallString(payload.call_id);
    const position = ordinal
      ? (positive(record.ordinal) ?? record.ordinal ?? locator.offset)
      : locator.offset;
    const uuid =
      smallString(payload.id) ?? `codex-${position}-${record.timestamp}`;
    const common = { uuid, timestamp: record.timestamp };
    switch (payload.type) {
      case "message":
        return {
          ...common,
          role: payload.role,
          content: payload.content,
          attachments: payload.attachments,
        };
      case "function_call":
      case "custom_tool_call":
        return {
          ...common,
          content: [
            {
              type: "tool_use",
              id: callId,
              name: payload.name,
              input: payload.arguments ?? payload.input,
            },
          ],
        };
      case "function_call_output":
      case "custom_tool_call_output":
        return {
          ...common,
          uuid: callId ? `${callId}-result` : uuid,
          content: [
            {
              type: "tool_result",
              tool_use_id: callId,
              content: payload.output,
            },
          ],
        };
      default:
        return undefined;
    }
  }
  const params = object(record.params);
  const update = object(params?.update);
  if (update) {
    const common = {
      timestamp: record.timestamp,
      uuid: grokEventUuid(params?._meta),
    };
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "user_message_chunk"
    )
      return {
        ...common,
        role:
          update.sessionUpdate === "user_message_chunk" ? "user" : "assistant",
        content:
          typeof update.content === "string"
            ? update.content
            : [update.content],
      };
    const callId = smallString(update.toolCallId);
    if (
      update.sessionUpdate === "tool_call_update" &&
      callId &&
      ["completed", "failed"].includes(String(update.status))
    )
      return {
        ...common,
        uuid: `${callId}:result`,
        content: [
          {
            type: "tool_result",
            tool_use_id: callId,
            content: [update.rawOutput, update.content],
            is_error: update.status === "failed",
          },
        ],
      };
    return undefined;
  }
  return record.type === "assistant" ||
    record.type === "user" ||
    record.type === "attachment"
    ? {
        ...record,
        ...(record.type === "attachment"
          ? { role: "user", attachments: [record.attachment] }
          : {}),
      }
    : undefined;
}

export function extractNativeMedia(
  raw: unknown,
  session: GallerySession,
  locator: MediaSourceLocator,
  fallbackTime: number,
  tools: ToolPaths,
  ordinal?: boolean,
  projectPath?: string,
  antigravity?: AntigravityMediaState,
): MediaIndexItem[] {
  const message = nativeMessage(raw, locator, ordinal, antigravity);
  return message
    ? collectReferences(
        message,
        session,
        {
          locator,
          timestampMs: timestamp(message.timestamp, fallbackTime),
          messageId:
            smallString(message.uuid) ??
            `${session.provider}-${locator.offset}`,
        },
        tools,
        projectPath,
      )
    : [];
}

export function extractLiveMedia(
  raw: unknown,
  session: GallerySession,
  tools: ToolPaths,
  transient?: ToolResultMediaStore,
): MediaIndexItem[] {
  const message = object(raw);
  const messageId = smallString(message?.uuid);
  if (!message || !messageId || message._isStreaming === true) return [];
  return collectReferences(
    message,
    session,
    {
      timestampMs: timestamp(message.timestamp, Date.now()),
      messageId,
    },
    tools,
    undefined,
    transient,
  );
}

/** Reacquire one inline result by byte address and verify the exact payload. */
export async function readLocatedMedia(
  locator: MediaSourceLocator,
  signal: AbortSignal,
): Promise<LocatedMedia | undefined> {
  const inline = locator.inline;
  if (
    !inline ||
    !Number.isSafeInteger(locator.offset) ||
    locator.offset < 0 ||
    !Number.isSafeInteger(locator.byteLength) ||
    locator.byteLength < 1 ||
    locator.byteLength > MAX_MEDIA_RECORD_BYTES
  )
    return;
  signal.throwIfAborted();
  const handle = await open(locator.path, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || locator.byteLength > stats.size - locator.offset)
      return;
    const line = Buffer.allocUnsafe(locator.byteLength);
    let filled = 0;
    while (filled < line.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        line,
        filled,
        line.length - filled,
        locator.offset + filled,
      );
      if (!bytesRead) return;
      filled += bytesRead;
    }
    const message = nativeMessage(JSON.parse(line.toString("utf8")), locator);
    const blocks = object(message?.message)?.content ?? message?.content;
    const candidates: MediaCandidate[] = [];
    if (Array.isArray(blocks)) {
      const results = blocks
        .map(object)
        .filter((block) => block?.type === "tool_result");
      if (results.length) {
        const index = results.findIndex(
          (block) => smallString(block?.tool_use_id) === inline.toolCallId,
        );
        if (index < 0) return;
        if (index === 0) resultCandidates(message?.toolUseResult, candidates);
        resultCandidates(results[index]?.content, candidates);
      } else
        userMedia(blocks, undefined, (candidate) => candidates.push(candidate));
    }
    const url = uniqueCandidates(candidates)[inline.index]?.url;
    const media = url && decodeInline(url);
    return media && media.contentHash === inline.contentHash
      ? media
      : undefined;
  } finally {
    await handle.close();
  }
}
