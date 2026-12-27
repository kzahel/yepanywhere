import { isAbsolute } from "node:path";
import {
  ALL_PERMISSION_MODES,
  EFFORT_LEVEL_ORDER,
  assertUrlProjectId,
  nativeSessionFamily,
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  type ProviderName,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { EffectiveSessionLaunchSettingsValue } from "../metadata/session-metadata-types.js";
import type {
  ProviderForkBoundary,
  ProviderForkSource,
} from "../sdk/providers/types.js";
import {
  snapshotCreationAttachments,
  type CreationAttachmentSnapshot,
} from "./creation-attachments.js";
import {
  snapshotCreationInput,
  type CreationInputSnapshot,
} from "./session-creation-input.js";
import {
  snapshotCreationLaunch,
  type CreationLaunchSnapshot,
} from "./session-creation-launch.js";
import { validateNativeSessionNamespace } from "./SessionIdentityStore.js";
import type { CreationLineage } from "./SessionRelationshipWriter.js";

interface CreationCopySnapshot {
  kind: "fork" | "clone";
  sourceSessionId: string;
  source: ProviderForkSource;
  upToMessageId?: string;
  boundary?: ProviderForkBoundary;
  title?: string;
}
export interface SavedCreationRequest {
  /** Hash of the submitted wire request, before mutable launch defaults. */
  submissionHash?: string;
  provider: ProviderName;
  projectId: UrlProjectId;
  projectPath: string;
  /** `projectPath` again, when it is a verified worktree the session keeps. */
  worktreePath?: string;
  /**
   * The project `projectPath` was a worktree of when this was requested, for
   * the checks before it runs. It files nothing: a session without
   * `worktreePath` stays listed by its folder's current link.
   */
  worktreeOwner?: UrlProjectId;
  message: string;
  intent?: "prepare" | "copy";
  copy?: CreationCopySnapshot;
  /** Trusted server-side operation context; never a submitted provenance hint. */
  lineage?: CreationLineage;
  settings: EffectiveSessionLaunchSettingsValue;
  /** Absent only on storage-foundation/legacy records with no runtime launch. */
  launch?: CreationLaunchSnapshot;
  input?: CreationInputSnapshot;
  attachments?: CreationAttachmentSnapshot;
}

/** An optional string from a caller, refused when empty or over `limit`. */
export function boundedCreationText(
  value: unknown,
  limit: number,
): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || value.length === 0 || value.length > limit)
    throw new Error("Invalid creation context field");
  return value;
}

function assertCreationIntent(request: SavedCreationRequest): void {
  if (
    request?.submissionHash !== undefined &&
    !/^[a-f0-9]{64}$/.test(request.submissionHash)
  )
    throw new Error("Invalid creation submission hash");
  if (
    request?.intent !== undefined &&
    (!["prepare", "copy"].includes(request.intent) ||
      (request.intent === "prepare" && request.message !== "") ||
      request.attachments !== undefined ||
      request.input?.nativeReceiptId ||
      (request.intent === "copy") !== Boolean(request.copy))
  )
    throw new Error("Invalid non-input session intent");
  if (request?.copy && request.intent !== "copy")
    throw new Error("Copy intent is required");
}

function snapshotCopyBoundary(
  b: ProviderForkBoundary,
  provider: ProviderName,
): ProviderForkBoundary {
  if (b.provider !== provider)
    throw new Error("Copy boundary provider mismatch");
  if (b.kind === "message" && boundedCreationText(b.messageId, 256))
    return { kind: b.kind, provider: b.provider, messageId: b.messageId };
  if (b.kind === "turn" && boundedCreationText(b.turnId, 256))
    return { kind: b.kind, provider: b.provider, turnId: b.turnId };
  if (b.kind === "entry" && boundedCreationText(b.entryId, 256))
    return { kind: b.kind, provider: b.provider, entryId: b.entryId };
  throw new Error("Invalid copy boundary");
}

function snapshotCreationCopy(
  c: CreationCopySnapshot,
  provider: ProviderName,
): CreationCopySnapshot {
  const source = c.source;
  if (
    !["fork", "clone"].includes(c.kind) ||
    !source ||
    !isAbsolute(source.filePath) ||
    !source.native ||
    source.native.family !== nativeSessionFamily(provider)
  )
    throw new Error("Invalid saved copy source");
  assertUrlProjectId(source.projectId);
  const native = nativeSessionRef(
    source.native.family,
    source.native.storageScope,
    parseNativeSessionId(source.native.id),
  );
  validateNativeSessionNamespace(native);
  const sourceSessionId = boundedCreationText(c.sourceSessionId, 128);
  if (!sourceSessionId) throw new Error("Copy requires its logical source");
  const boundary = c.boundary && snapshotCopyBoundary(c.boundary, provider);
  return {
    kind: c.kind,
    sourceSessionId,
    source: {
      native,
      filePath: source.filePath,
      projectId: source.projectId,
    },
    ...(boundary ? { boundary } : {}),
    ...(c.upToMessageId
      ? { upToMessageId: boundedCreationText(c.upToMessageId, 256) }
      : {}),
    ...(c.title ? { title: boundedCreationText(c.title, 4096) } : {}),
  };
}

type SavedThinking = SavedCreationRequest["settings"]["thinking"];

function snapshotCreationThinking(t: SavedThinking): SavedThinking {
  if (
    t !== null &&
    (!t || !["adaptive", "enabled", "disabled"].includes(t.type))
  )
    throw new Error("Invalid saved thinking settings");
  if (
    t?.type === "enabled" &&
    t.budgetTokens !== undefined &&
    (!Number.isSafeInteger(t.budgetTokens) || t.budgetTokens < 0)
  )
    throw new Error("Invalid thinking budget");
  if (
    t &&
    "display" in t &&
    t.display !== undefined &&
    t.display !== "summarized" &&
    t.display !== "omitted"
  )
    throw new Error("Invalid thinking display");
  if (t === null) return null;
  if (t.type === "disabled") return { type: t.type };
  return {
    type: t.type,
    ...(t.type === "enabled" && t.budgetTokens !== undefined
      ? { budgetTokens: t.budgetTokens }
      : {}),
    ...(t.display !== undefined ? { display: t.display } : {}),
  };
}

function snapshotCreationSettings(
  s: SavedCreationRequest["settings"],
): SavedCreationRequest["settings"] {
  if (
    !s ||
    !ALL_PERMISSION_MODES.includes(s.permissionMode) ||
    !(s.requestedModel === null || typeof s.requestedModel === "string") ||
    !(s.serviceTier === null || typeof s.serviceTier === "string") ||
    !(s.effort === null || EFFORT_LEVEL_ORDER.includes(s.effort))
  )
    throw new Error("Invalid saved launch settings");
  return {
    requestedModel: s.requestedModel,
    permissionMode: s.permissionMode,
    thinking: snapshotCreationThinking(s.thinking),
    effort: s.effort,
    serviceTier: s.serviceTier,
  };
}

function snapshotCreationLineage(lineage: CreationLineage): CreationLineage {
  return {
    ...(lineage.asideOf ? { asideOf: parseYaSessionId(lineage.asideOf) } : {}),
    ...(lineage.continuedFrom
      ? { continuedFrom: parseYaSessionId(lineage.continuedFrom) }
      : {}),
  };
}

/** Validate a creation request and keep only the fields that are saved. */
export function snapshotCreationRequest(
  request: SavedCreationRequest,
): SavedCreationRequest {
  assertCreationIntent(request);
  const copy =
    request?.copy && snapshotCreationCopy(request.copy, request.provider);
  if (
    !request ||
    // Admission and dispatch refuse a removed provider; its record stays readable.
    typeof request.provider !== "string" ||
    typeof request.message !== "string" ||
    typeof request.projectPath !== "string" ||
    !isAbsolute(request.projectPath)
  )
    throw new Error("Invalid saved creation request");
  if (
    request.worktreePath !== undefined &&
    request.worktreePath !== request.projectPath
  )
    throw new Error("Invalid saved creation worktree");
  assertUrlProjectId(request.projectId);
  if (request.worktreeOwner !== undefined)
    assertUrlProjectId(request.worktreeOwner);
  const settings = snapshotCreationSettings(request.settings);
  return {
    provider: request.provider,
    ...(request.lineage
      ? { lineage: snapshotCreationLineage(request.lineage) }
      : {}),
    ...(request.submissionHash
      ? { submissionHash: request.submissionHash }
      : {}),
    projectId: request.projectId,
    projectPath: request.projectPath,
    ...(request.worktreePath ? { worktreePath: request.worktreePath } : {}),
    ...(request.worktreeOwner ? { worktreeOwner: request.worktreeOwner } : {}),
    message: request.message,
    ...(request.intent ? { intent: request.intent } : {}),
    ...(copy ? { copy } : {}),
    ...(request.launch !== undefined
      ? { launch: snapshotCreationLaunch(request.launch) }
      : {}),
    ...(request.input !== undefined
      ? { input: snapshotCreationInput(request.input) }
      : {}),
    ...(request.attachments !== undefined
      ? { attachments: snapshotCreationAttachments(request.attachments) }
      : {}),
    settings,
  };
}
