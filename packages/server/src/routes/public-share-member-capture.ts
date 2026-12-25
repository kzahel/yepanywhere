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
  grant: Pick<PublicShareGrant, "selection">,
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
  return liveSubagentMembers(grant, listed.subagents);
}

/**
 * What a capture of these grants' session may name as a sender. Links frozen
 * together share that copy, so it can name a worker only one of them opens.
 */
export function publicShareGrantSenderKeys(
  grants: readonly Pick<PublicShareGrant, "source" | "selection">[],
): Map<string, string> {
  const root = grants[0]?.source;
  return root
    ? publicShareSenderKeys(
        root,
        grants.map(({ selection }) => selection),
      )
    : new Map();
}

/**
 * Captures every member that freezing these grants of one session needs, then
 * runs the freeze. The grants must name the same source. Nothing a viewer can
 * open changes unless every capture succeeds, and what no grant took is
 * collected afterwards.
 */
export async function withCapturedMembers<T>(
  deps: PublicShareCaptureDeps,
  grants: readonly Pick<PublicShareGrant, "source" | "selection">[],
  freeze: (membersFor: MembersFor) => Promise<T>,
): Promise<T> {
  const selected = grants.filter(({ selection }) => selection);
  const senderKeys = publicShareGrantSenderKeys(selected);
  const captured = new Map<string, PublicShareFrozenMember>();
  const subagentKeys: string[] = [];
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
    const following = selected.find(
      ({ selection }) => selection?.includeSubagents,
    );
    if (following)
      for (const subagent of await selectedSubagents(deps, following)) {
        subagentKeys.push(subagent.key);
        await capture(subagent, () =>
          capturePublicShareSubagent(deps, following.source, subagent),
        );
      }
    for (const { title, validate } of validators)
      await validate().catch((error: unknown) => {
        throw memberCaptureError(title, error);
      });

    return await freeze(({ selection }) => {
      if (!selection) return undefined;
      const keys = [
        ...(selection.workers ?? []).map(({ key }) => key),
        ...(selection.includeSubagents ? subagentKeys : []),
      ];
      const members = keys.flatMap((key) => captured.get(key) ?? []);
      if (
        members.length < keys.length ||
        (selection.includeSubagents && !following)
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
