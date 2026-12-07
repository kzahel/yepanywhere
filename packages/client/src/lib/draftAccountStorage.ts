/** The browser storage address for a draft belonging to one account. */
export function accountDraftStorageKey(
  key: string,
  owner: string | null,
): string {
  return owner ? `draft-account:${encodeURIComponent(owner)}:${key}` : key;
}

export const draftAccountOwners = new Map<string, string>();

export function draftAccountOwner(source: string): string | undefined {
  return (
    draftAccountOwners.get(source) ??
    localStorage.getItem(`draft-owner:${encodeURIComponent(source)}`) ??
    undefined
  );
}

const ASYNC_QUESTION_PREFIX = "yep-async-questions:";

/**
 * The source an async-question key names. Source keys may contain ":", so
 * the longest known source wins: one registered this session, or one whose
 * owner was persisted earlier (a background host after a reload, before it
 * becomes current), so its records keep their account-scoped address.
 */
export function draftAsyncQuestionSource(
  key: string,
  registered: readonly string[],
): string | undefined {
  const candidates = new Set(registered);
  const rest = key.slice(ASYNC_QUESTION_PREFIX.length);
  for (let end = rest.indexOf(":"); end > 0; end = rest.indexOf(":", end + 1)) {
    const source = rest.slice(0, end);
    // The default superuser's owner is "", which is still a saved owner.
    const owner = `draft-owner:${encodeURIComponent(source)}`;
    if (localStorage.getItem(owner) !== null) candidates.add(source);
  }
  return [...candidates]
    .sort((a, b) => b.length - a.length)
    .find((source) => key.startsWith(`${ASYNC_QUESTION_PREFIX}${source}:`));
}

export function draftPhysicalStorageKey(
  key: string,
  address: { source: string; slot: { kind: string } },
): string {
  const owner =
    draftAccountOwners.get(address.source) ??
    localStorage.getItem(`draft-owner:${encodeURIComponent(address.source)}`);
  const sourceKey =
    address.slot.kind === "handoff" && address.source !== "local"
      ? `draft-source:${encodeURIComponent(address.source)}:${key}`
      : key;
  return accountDraftStorageKey(sourceKey, owner);
}
