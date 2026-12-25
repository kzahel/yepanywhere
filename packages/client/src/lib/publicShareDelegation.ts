/** What a public share says about the delegated work it includes. */
import {
  PUBLIC_SHARE_ROOT_MEMBER_KEY,
  type PublicSessionShareResponse,
  type PublicShareDelegation,
  type PublicShareDelegationMember,
  type PublicShareHistory,
} from "@yep-anywhere/shared";

// A chunked transfer carries these on the session, every other response on
// the share.
export function shareDelegation({
  share,
  session,
}: PublicSessionShareResponse): PublicShareDelegation | undefined {
  return share.delegation ?? session.delegation;
}

export function shareHistory({
  share,
  session,
}: PublicSessionShareResponse): PublicShareHistory | undefined {
  return share.history ?? session.history;
}

/** Whether a reply carries the member asked for. A server that predates
 * members ignores the request's key and sends the root instead. */
export function repliesForMember(
  delegation: PublicShareDelegation | undefined,
  memberKey: string,
): boolean {
  return (delegation?.currentKey ?? PUBLIC_SHARE_ROOT_MEMBER_KEY) === memberKey;
}

/** The request parameter that selects a member; none for the root. */
export function shareMemberParam(
  memberKey: string | undefined,
): string | undefined {
  return memberKey && memberKey !== PUBLIC_SHARE_ROOT_MEMBER_KEY
    ? memberKey
    : undefined;
}

/** Adds the member a request or link is about. */
export function setShareMemberParam(
  params: URLSearchParams,
  memberKey: string | undefined,
): void {
  const member = shareMemberParam(memberKey);
  if (member) params.set("member", member);
}

export interface ShareMemberRow {
  member: PublicShareDelegationMember;
  depth: number;
}

/** Members beneath the one that launched them, in the order given. A member
 * whose parent is not included sits beneath the root. */
export function outlineShareMembers(
  members: readonly PublicShareDelegationMember[],
): ShareMemberRow[] {
  const keys = new Set(members.map(({ key }) => key));
  const childrenOf = new Map<string | null, PublicShareDelegationMember[]>();
  for (const member of members) {
    const parent =
      member.kind === "root"
        ? null
        : member.parentKey && keys.has(member.parentKey)
          ? member.parentKey
          : PUBLIC_SHARE_ROOT_MEMBER_KEY;
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), member]);
  }
  const rows: ShareMemberRow[] = [];
  const placed = new Set<string>();
  const place = (parent: string | null, depth: number) => {
    for (const member of childrenOf.get(parent) ?? []) {
      if (placed.has(member.key)) continue;
      placed.add(member.key);
      rows.push({ member, depth });
      place(member.key, depth + 1);
    }
  };
  place(null, 0);
  // A parent cycle reaches nothing above; those members stay selectable.
  for (const member of members) {
    if (!placed.has(member.key)) rows.push({ member, depth: 1 });
  }
  return rows;
}

/** The member to return to from this one. */
export function shareMemberParent(
  members: readonly PublicShareDelegationMember[],
  memberKey: string,
): PublicShareDelegationMember | undefined {
  if (memberKey === PUBLIC_SHARE_ROOT_MEMBER_KEY) return undefined;
  const parentKey = members.find(({ key }) => key === memberKey)?.parentKey;
  return (
    members.find(({ key }) => key === parentKey) ??
    members.find(({ kind }) => kind === "root")
  );
}
