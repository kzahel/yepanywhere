import {
  PUBLIC_SHARE_MAX_SUBAGENTS,
  PUBLIC_SHARE_ROOT_MEMBER_KEY,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import {
  type PublicShareFrozenMember,
  publicShareSenderKeys,
  type PublicShareWorker,
} from "../services/public-share-members.js";
import { PublicShareRevisionLimitError } from "../services/PublicShareRevisionRepository.js";
import {
  PublicShareCaptureError,
  type PublicShareCapture,
} from "../services/PublicShareService.js";
import type { PublicShareGrant } from "../services/PublicShareStore.js";
import type { PublicShareCaptureDeps } from "./public-share-access.js";
import {
  captureCompletePublicShare,
  capturePublicShareSubagent,
} from "./public-share-capture.js";
import {
  liveSubagentMembers,
  type LiveSubagentMember,
} from "./public-share-delegation.js";

type MembersFor = (
  grant: Pick<PublicShareGrant, "selection"> & { shareId?: string },
) => PublicShareFrozenMember[] | undefined;

function memberCaptureError(title: string, error: unknown): Error {
  if (error instanceof PublicShareCaptureError)
    return new PublicShareCaptureError(
      `Could not capture "${title}": ${error.message}`,
      error.code,
    );
  if (error instanceof PublicShareRevisionLimitError)
    return new PublicShareCaptureError(
      `Could not capture "${title}": it is too large to freeze`,
      "too-large",
    );
  getLogger().warn({ err: error }, "Public share member capture failed");
  return new PublicShareCaptureError(
    `Could not capture "${title}"`,
    "source-changed",
  );
}

async function selectedSubagents(
  deps: PublicShareCaptureDeps,
  grant: Pick<PublicShareGrant, "source">,
  parentKey: string,
): Promise<LiveSubagentMember[]> {
  const listed = await deps.loadSubagents?.(
    grant.source.projectId,
    grant.source.sessionId,
    { fresh: true },
  );
  if (!listed?.known)
    throw new PublicShareCaptureError(
      "The list of subagents is not available yet; retry",
      "incomplete-history",
    );
  if (listed.truncated)
    throw new PublicShareCaptureError(
      `This session has more than ${PUBLIC_SHARE_MAX_SUBAGENTS} subagents, too many to freeze`,
      "too-large",
    );
  return liveSubagentMembers(grant, listed.subagents, parentKey);
}

/** A shared revision may name only senders visible on every recipient link. */
export function publicShareGrantSenderKeys(
  grants: readonly Pick<PublicShareGrant, "source" | "selection">[],
): Map<string, string> {
  const first = grants[0];
  if (!first) return new Map();
  const keys = publicShareSenderKeys(first.source, [first.selection]);
  for (const grant of grants.slice(1)) {
    const allowed = publicShareSenderKeys(grant.source, [grant.selection]);
    for (const [id, key] of keys) if (allowed.get(id) !== key) keys.delete(id);
  }
  return keys;
}

/**
 * Captures every member that freezing these grants of one session needs, then
 * runs the freeze. The grants must name the same source. Nothing a viewer can
 * open changes unless every capture succeeds, and what no grant took is
 * collected afterwards.
 */
export async function withCapturedMembers<T>(
  deps: PublicShareCaptureDeps,
  grants: readonly (Pick<PublicShareGrant, "source" | "selection"> & {
    shareId?: string;
  })[],
  freeze: (membersFor: MembersFor) => Promise<T>,
): Promise<T> {
  const recipients = new Set(grants.map((grant) => grant.shareId));
  const selected = grants.filter(({ selection }) => selection);
  const senderKeys = publicShareGrantSenderKeys(selected);
  const captured = new Map<string, PublicShareFrozenMember>();
  const subagentKeys = new Map<string, string[]>();
  const validators: Array<{ title: string; validate: () => Promise<void> }> =
    [];
  const capture = async (
    member: PublicShareWorker | LiveSubagentMember,
    load: () => Promise<PublicShareCapture | null>,
  ) => {
    if (captured.has(member.key)) return;
    try {
      const content = await load();
      if (!content)
        throw new PublicShareCaptureError(
          "it cannot be read",
          "incomplete-history",
        );
      captured.set(
        member.key,
        await deps.publicShareService.stageMember(
          {
            key: member.key,
            kind: "nativeId" in member ? "subagent" : "worker",
            title: member.title,
            source: {
              ...member.source,
              provider: content.snapshot.provider,
            },
            ...("nativeId" in member
              ? { parentKey: member.parentKey, toolUseId: member.toolUseId }
              : { parentKey: PUBLIC_SHARE_ROOT_MEMBER_KEY }),
          },
          content,
        ),
      );
      validators.push({
        title: member.title,
        validate: content.validateBeforeAuthority,
      });
    } catch (error) {
      throw memberCaptureError(member.title, error);
    }
  };

  try {
    for (const { selection } of selected)
      for (const worker of selection?.workers ?? [])
        await capture(worker, () =>
          captureCompletePublicShare(
            deps,
            worker.source.projectId,
            worker.source.sessionId,
            senderKeys,
          ),
        );
    for (const { source, selection } of selected) {
      if (!selection?.includeSubagents) continue;
      let count = 0;
      for (const parent of [
        { source, key: PUBLIC_SHARE_ROOT_MEMBER_KEY },
        ...(selection.workers ?? []),
      ]) {
        let keys = subagentKeys.get(parent.key);
        if (!keys) {
          const children = await selectedSubagents(deps, parent, parent.key);
          keys = children.map(({ key }) => key);
          subagentKeys.set(parent.key, keys);
          for (const child of children)
            await capture(child, () =>
              capturePublicShareSubagent(deps, child.parent, child),
            );
        }
        count += keys.length;
        if (count > PUBLIC_SHARE_MAX_SUBAGENTS)
          throw new PublicShareCaptureError(
            "Too many subagents across the selected sessions to freeze",
            "too-large",
          );
      }
    }
    for (const { title, validate } of validators)
      await validate().catch((error: unknown) => {
        throw memberCaptureError(title, error);
      });

    return await freeze(({ selection, shareId }) => {
      if (!recipients.has(shareId))
        throw new PublicShareCaptureError(
          "A link was created during capture. Please retry.",
          "source-changed",
        );
      if (!selection) return undefined;
      const workers = (selection.workers ?? []).map(({ key }) => key);
      const parents = selection.includeSubagents
        ? [PUBLIC_SHARE_ROOT_MEMBER_KEY, ...workers]
        : [];
      const keys = [
        ...workers,
        ...parents.flatMap((key) => subagentKeys.get(key) ?? []),
      ];
      const members = keys.flatMap((key) => captured.get(key) ?? []);
      if (
        members.length < keys.length ||
        parents.some((key) => !subagentKeys.has(key))
      )
        throw new PublicShareCaptureError(
          "Another link changed what this session shares; retry",
          "source-changed",
        );
      return members;
    });
  } finally {
    await deps.publicShareService.releaseStaged(
      [...captured.values()].map(({ shareStateId }) => shareStateId),
    );
  }
}
