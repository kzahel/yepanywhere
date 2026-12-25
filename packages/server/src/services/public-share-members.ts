import {
  PUBLIC_SHARE_MAX_SUBAGENTS,
  PUBLIC_SHARE_MAX_WORKERS,
  PUBLIC_SHARE_ROOT_MEMBER_KEY,
  PUBLIC_SHARE_TITLE_MAX_LENGTH,
} from "@yep-anywhere/shared";
import { createHash } from "node:crypto";
import type {
  PublicShareLinkedFileMode,
  PublicShareSource,
} from "./PublicShareRevisionRepository.js";
import type { PublicShareGrant } from "./PublicShareStore.js";

/**
 * The transcripts one share link opens beyond its own session.
 *
 * A live grant records what the owner chose: whether to follow the session's
 * subagents, and a fixed list of workers. A frozen representation instead pins
 * every member with a revision of its own. Only these two lists authorize a
 * member. A key names one and proves nothing.
 */
export interface PublicShareWorker {
  key: string;
  title: string;
  source: PublicShareSource;
}

export interface PublicShareSelection {
  includeSubagents?: true;
  workers?: PublicShareWorker[];
}

export interface PublicShareMemberIdentity {
  key: string;
  parentKey?: string;
  kind: "worker" | "subagent";
  title: string;
  toolUseId?: string;
  /** For a subagent, the shared session's project and its own member key. */
  source: PublicShareSource;
}

export interface PublicShareFrozenMember extends PublicShareMemberIdentity {
  shareStateId: string;
  revisionId: string;
  capturedAt: string;
  linkedFileMode: PublicShareLinkedFileMode;
  snapshotBytes: number;
}

/** A live subagent, and where its provider keeps it. */
export interface PublicShareLiveSubagent extends PublicShareMemberIdentity {
  kind: "subagent";
  parent: PublicShareSource;
  nativeId: string;
}

/**
 * A grant narrowed to one member. It reads like a grant of that session alone,
 * so whatever serves a grant serves a member the same way.
 */
export interface PublicShareMemberView extends PublicShareGrant {
  member: {
    key: string;
    /** The session the link was made for. */
    root: PublicShareSource;
    subagent?: { parent: PublicShareSource; nativeId: string };
  };
}

const MEMBER_KEY_REGEX = /^[sw]-[A-Za-z0-9_-]{22}$/;

function memberKey(prefix: "s" | "w", ...identity: string[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["public-share-member", prefix, ...identity]))
    .digest("base64url");
  return `${prefix}-${digest.slice(0, 22)}`;
}

/** The same in every share, so links frozen together can share a revision. */
export function workerMemberKey(source: PublicShareSource): string {
  return memberKey("w", source.projectId, source.sessionId);
}

export function subagentMemberKey(
  parent: PublicShareSource,
  nativeId: string,
): string {
  return memberKey("s", parent.projectId, parent.sessionId, nativeId);
}

/** The member key of each session these choices let a link name as a sender. */
export function publicShareSenderKeys(
  root: PublicShareSource,
  selections: Iterable<PublicShareSelection | undefined>,
): Map<string, string> {
  const keys = new Map<string, string>();
  for (const selection of selections) {
    if (!selection) continue;
    keys.set(root.sessionId, PUBLIC_SHARE_ROOT_MEMBER_KEY);
    for (const { key, source } of selection.workers ?? [])
      keys.set(source.sessionId, key);
  }
  return keys;
}

/** The members a frozen link, or this viewer's freeze of a live one, pins. */
export function pinnedShareMembers(
  grant: PublicShareGrant,
  viewerId: string | undefined,
): PublicShareFrozenMember[] | undefined {
  const snapshots = grant.viewerSnapshots;
  const snapshot =
    viewerId && snapshots
      ? Object.getOwnPropertyDescriptor(snapshots, viewerId)?.value
      : undefined;
  if (snapshot) return snapshot.members ?? [];
  return grant.mode === "frozen" ? (grant.members ?? []) : undefined;
}

/** The grant as a viewer reading one of its members sees it. */
export function publicShareMemberView(
  grant: PublicShareGrant,
  viewerId: string | undefined,
  member: PublicShareWorker | PublicShareLiveSubagent | PublicShareFrozenMember,
): PublicShareMemberView {
  const {
    revisionId: _revisionId,
    capturedAt: _capturedAt,
    linkedFileMode: _linkedFileMode,
    snapshotBytes: _snapshotBytes,
    primaryAvailability: _primaryAvailability,
    repairRequired: _repairRequired,
    viewerSnapshots: _viewerSnapshots,
    members: _members,
    ...link
  } = grant;
  const view: PublicShareMemberView = {
    ...link,
    title: member.title,
    initialPrompt: null,
    source: member.source,
    member: {
      key: member.key,
      root: grant.source,
      ...("nativeId" in member
        ? { subagent: { parent: member.parent, nativeId: member.nativeId } }
        : {}),
    },
  };
  if (!("revisionId" in member)) return view;
  const revision = {
    revisionId: member.revisionId,
    capturedAt: member.capturedAt,
    linkedFileMode: member.linkedFileMode,
    snapshotBytes: member.snapshotBytes,
  };
  view.shareStateId = member.shareStateId;
  return grant.mode === "frozen" || !viewerId
    ? { ...view, ...revision, primaryAvailability: "available" }
    : {
        ...view,
        viewerSnapshots: {
          [viewerId]: { ...revision, availability: "available" },
        },
      };
}

/** Every share state a grant holds content in, with the revision it uses. */
export function* publicShareGrantRevisions(
  grant: PublicShareGrant,
): Generator<{ shareStateId: string; revisionId?: string }> {
  const { shareStateId } = grant;
  yield { shareStateId, revisionId: grant.revisionId };
  yield* grant.members ?? [];
  for (const snapshot of Object.values(grant.viewerSnapshots ?? {})) {
    yield { shareStateId, revisionId: snapshot.revisionId };
    yield* snapshot.members ?? [];
  }
}

export function publicShareStateIds(
  grants: Iterable<PublicShareGrant>,
): string[] {
  const ids = new Set<string>();
  for (const grant of grants)
    for (const { shareStateId } of publicShareGrantRevisions(grant))
      ids.add(shareStateId);
  return [...ids];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isOptionalText(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isMemberSource(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.projectId === "string" &&
    typeof value.sessionId === "string"
  );
}

function isNamedMember(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value.key === "string" &&
    MEMBER_KEY_REGEX.test(value.key) &&
    typeof value.title === "string" &&
    value.title.length <= PUBLIC_SHARE_TITLE_MAX_LENGTH &&
    isMemberSource(value.source)
  );
}

export function isPublicShareSelection(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.includeSubagents === undefined || value.includeSubagents === true) &&
    (value.workers === undefined ||
      (Array.isArray(value.workers) &&
        value.workers.length <= PUBLIC_SHARE_MAX_WORKERS &&
        value.workers.every(isNamedMember)))
  );
}

export function arePublicShareFrozenMembers(
  value: unknown,
  patterns: { stateId: RegExp; revisionId: RegExp },
): boolean {
  return (
    Array.isArray(value) &&
    value.length <= PUBLIC_SHARE_MAX_WORKERS + PUBLIC_SHARE_MAX_SUBAGENTS &&
    new Set(value.map((member) => member?.key)).size === value.length &&
    value.every(
      (member) =>
        isNamedMember(member) &&
        (member.kind === "worker" || member.kind === "subagent") &&
        isOptionalText(member.parentKey) &&
        isOptionalText(member.toolUseId) &&
        typeof member.shareStateId === "string" &&
        patterns.stateId.test(member.shareStateId) &&
        typeof member.revisionId === "string" &&
        patterns.revisionId.test(member.revisionId) &&
        typeof member.capturedAt === "string" &&
        (member.linkedFileMode === "cow" || member.linkedFileMode === "live") &&
        Number.isSafeInteger(member.snapshotBytes) &&
        (member.snapshotBytes as number) >= 0,
    )
  );
}
