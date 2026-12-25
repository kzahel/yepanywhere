/**
 * What an unauthenticated share viewer receives of a session.
 *
 * Session, row and content-block fields are allowlists: a field reaches a
 * viewer only when the shared transcript view reads it, so a field a provider
 * or YA adds later stays private until it is listed here. Tool inputs and
 * results are the transcript's own content and pass whole, except for bodies
 * no view shows.
 */
import {
  type AppContentBlock,
  type AppMessage,
  type AppSession,
  isInjectedContinuationPrompt,
  isPostCompactReplayText,
  PROJECT_BOSS_NEWS_TEXT,
  type ProjectPathLinkTarget,
  splitProjectBossNote,
} from "@yep-anywhere/shared";
import { isClaudeTurnCompanion } from "@yep-anywhere/shared/transcript/claudeTurnCompanion";
import { hasClaudeNarrationSignature } from "@yep-anywhere/shared/transcript/narration";
import { contentBlocksText } from "@yep-anywhere/shared/transcript/slashCommandBodies";

type Fields = Record<string, unknown>;

const ROW_FIELDS = [
  "type",
  "subtype",
  "role",
  "id",
  "uuid",
  "parentUuid",
  "promptId",
  "timestamp",
  "inputMessageIds",
  "turnIndex",
  "isMeta",
  "isSynthetic",
  "isSubagent",
  "isCompactSummary",
  "isAbortedMidStream",
  "staysIfReplyIsCut",
  "narration_block_indexes",
  "orphanedToolUseIds",
  "rewoundGroup",
  "rewoundGroupId",
  "rewoundParentGroupId",
  "toolResultMedia",
  "codexUserTurnProvenance",
  "codexAgentMessageDelivery",
  "codexAsyncQuestions",
  "codexToolName",
  "codexToolNamespace",
  "codexWillRetry",
  "error",
  "error_code",
  "lost",
  "level",
  "toolUseID",
  "details",
  "detailsOpen",
  "compactMetadata",
  "compactSummaryText",
  "configModel",
  "configThinking",
  "configMismatch",
  "originalModel",
  "original_model",
  "fallbackModel",
  "fallback_model",
  "apiRefusalCategory",
  "api_refusal_category",
  "scope",
  "_bodyTrimmed",
  "_html",
  "_isStreaming",
  "_source",
] as const;

const BLOCK_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["text", ["text", "_html"]],
  ["input_text", ["text"]],
  ["output_text", ["text"]],
  ["thinking", ["thinking", "_html", "_thinkingCut"]],
  [
    "tool_use",
    [
      "id",
      "name",
      "input",
      "_completedWithoutResult",
      "_displayActions",
      "_mcpApp",
    ],
  ],
  [
    "tool_result",
    [
      "tool_use_id",
      "content",
      "is_error",
      "_trimmedOutput",
      "_projectPathLinks",
    ],
  ],
  ["image", ["source"]],
  ["document", ["source", "title"]],
  ["input_image", ["image_url", "file_path", "mime_type"]],
  ["tool_reference", ["tool_name"]],
  ["fallback", ["from", "to"]],
]);

/** System rows the transcript view draws, or reads to draw another row. */
export const VISIBLE_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  "away_summary",
  "codex_tool_orphans",
  "compact_boundary",
  "config_ack",
  "content_filter_block",
  "informational",
  "local_command",
  "model_refusal_fallback",
  "rewound_group",
  "session_writes_lost",
  "subagent_activity",
  "tool_output",
  "turn_aborted",
]);

const IDE_SELECTION = /<ide_selection>[\s\S]*?(?:<\/ide_selection>|$)/g;

/**
 * A boss note in stored preview text, whose line breaks may be collapsed and
 * whose end may be cut off. An unclosed note hides the rest.
 */
const PREVIEW_BOSS_NOTE =
  /(^|\s-{8}\s)(\s*(?:(?:\([^)]*\)|\[sent [^\]]+\])\s*)*)<ya-boss>\s[\s\S]*?(?:<\/ya-boss>\s*|$)/g;

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pick(source: Fields, names: readonly string[]): Fields {
  const picked: Fields = {};
  for (const name of names) {
    if (source[name] !== undefined) picked[name] = source[name];
  }
  return picked;
}

/** Text typed for the agent, without what YA or an editor put around it. */
function publicUserText(text: string): string {
  let noted = false;
  let rest = text;
  for (;;) {
    const { note, text: without } = splitProjectBossNote(rest);
    if (note === undefined) break;
    noted = true;
    rest = without;
  }
  // YA's own news row says nothing once its note is gone.
  if (noted && rest.trim() === PROJECT_BOSS_NEWS_TEXT) return "";
  return rest.replace(IDE_SELECTION, "");
}

/**
 * A title or prompt preview fit for a viewer. Apply it before shortening or
 * collapsing the text; text already stored that way is accepted too.
 */
export function publicSharePromptText(text: string): string {
  return publicUserText(text)
    .replace(PREVIEW_BOSS_NOTE, "$1$2")
    .replace(IDE_SELECTION, "")
    .trim();
}

function publicPathLinks(links: unknown, text: string): Fields {
  if (!Array.isArray(links)) return {};
  const visible = (links as ProjectPathLinkTarget[]).filter((link) =>
    text.includes(link.text),
  );
  return visible.length > 0 ? { _projectPathLinks: visible } : {};
}

function publicBlock(block: AppContentBlock, fromUser: boolean): Fields {
  // An unlisted block keeps its place: rows are identified by block index.
  const projected: Fields = {
    type: block.type,
    ...pick(block, BLOCK_FIELDS.get(block.type) ?? []),
  };
  if (block.type === "text" && fromUser && typeof block.text === "string") {
    projected.text = publicUserText(block.text);
  }
  if (
    block.type === "thinking" &&
    hasClaudeNarrationSignature(block.signature)
  ) {
    // The header alone marks narration; the rest is the provider's own state.
    projected.signature = (block.signature as string).slice(0, 48);
  }
  if (block.type === "tool_use" && isFields(block.input)) {
    projected.input = { ...block.input };
  }
  if (block.type === "tool_result") {
    projected.content = publicContent(block.content, false);
  }
  return projected;
}

function publicContent(content: unknown, fromUser: boolean): unknown {
  if (typeof content === "string") {
    return fromUser ? publicUserText(content) : content;
  }
  if (!Array.isArray(content)) return content;
  return content.map((block: AppContentBlock | string) =>
    typeof block === "string" ? block : publicBlock(block, fromUser),
  );
}

/** A structured result without the pre-edit file, which no view shows. */
function publicToolResult(result: unknown): unknown {
  if (!isFields(result)) return result;
  const { originalFile: _originalFile, ...shown } = result;
  return shown;
}

/** Rows the transcript view skips, whose bodies a viewer could still read. */
function isHiddenRow(row: Fields, content: unknown): boolean {
  if (row.type === "system") {
    return !VISIBLE_SYSTEM_SUBTYPES.has(String(row.subtype));
  }
  if (row.type !== "user" && row.type !== "assistant" && row.type !== "error") {
    return true;
  }
  if (isClaudeTurnCompanion(row) || isInjectedContinuationPrompt(row)) {
    return true;
  }
  return (
    row.type === "user" &&
    (typeof content === "string" || Array.isArray(content)) &&
    isPostCompactReplayText(contentBlocksText(content))
  );
}

function publicRow(message: AppMessage): AppMessage | null {
  if (!isFields(message)) return null;
  const row: Fields = message;
  const nested = isFields(row.message) ? row.message : undefined;
  const content = nested?.content ?? row.content;
  if (isHiddenRow(row, content)) return null;

  const fromUser = row.type === "user";
  const projected = pick(row, ROW_FIELDS);
  if (row.content !== undefined) {
    projected.content = publicContent(row.content, fromUser);
  }
  if (nested) {
    projected.message = {
      ...pick(nested, ["role", "model", "_html"]),
      content: publicContent(nested.content, fromUser),
    };
  }
  if (isFields(row.origin) && row.origin.kind === "task-notification") {
    projected.origin = { kind: row.origin.kind };
  }
  for (const name of ["toolUseResult", "tool_use_result"]) {
    if (row[name] !== undefined) projected[name] = publicToolResult(row[name]);
  }
  // Links a note's text resolved to must not outlive the note.
  const shown = nested
    ? (projected.message as Fields).content
    : projected.content;
  if (typeof shown === "string") {
    Object.assign(projected, publicPathLinks(row._projectPathLinks, shown));
  }
  return projected as unknown as AppMessage;
}

/**
 * The session a share viewer receives. Rows and blocks are new objects, so
 * rendering the result leaves the caller's session unchanged.
 */
export function projectPublicShareSession(session: AppSession): AppSession {
  const title = (text: string | null) =>
    text === null ? null : publicSharePromptText(text) || null;
  return {
    id: session.id,
    projectId: session.projectId,
    title: title(session.title),
    fullTitle: title(session.fullTitle),
    ...(session.customTitle !== undefined
      ? { customTitle: session.customTitle }
      : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messageCount,
    provider: session.provider,
    ownership: { owner: "none" },
    messages: Array.isArray(session.messages)
      ? session.messages.flatMap((message) => publicRow(message) ?? [])
      : [],
  };
}
