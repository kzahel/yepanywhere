import { useEffect, useMemo, useState } from "react";
import type { InboxItem } from "../api/inbox";
import type { InboxTreeGroup, InboxTreeSections } from "../lib/inboxHierarchy";

/** The fields that say which session a row is and what it is asking for. */
type AttentionRow = Pick<InboxItem, "sessionId" | "pendingInputType">;

/** One thing a session is asking for. Inbox rows carry no request id. */
const attentionKey = (item: AttentionRow) =>
  `${item.sessionId}:${item.pendingInputType ?? ""}`;

/** What a tree's children are asking for, which opens it. */
function attentionInTree<T extends AttentionRow>(
  group: InboxTreeGroup<T>,
): string[] {
  return group.children
    .filter((child) => child.status === "attention")
    .map((child) => attentionKey(child.item));
}

/**
 * Which Grouped Inbox trees are open. A tree whose child needs attention opens
 * by itself. Collapsing it holds until a child asks for something else.
 *
 * `attention` is every session needing attention before view filters, so hiding
 * a child, or showing Inbox Flat, does not pass for its request being answered.
 */
export function useInboxTreeExpansion<T extends AttentionRow>(
  sections: InboxTreeSections<T>,
  attention: readonly T[],
) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  /** Requests whose tree was collapsed anyway. */
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const attentionByRoot = useMemo(
    () =>
      new Map(
        Object.values(sections)
          .flat()
          .filter((group) => group.children.length > 0)
          .map((group) => [group.root.sessionId, attentionInTree(group)]),
      ),
    [sections],
  );
  const rootIds = [...attentionByRoot.keys()];

  useEffect(() => {
    const waiting = new Set(attention.map(attentionKey));
    setDismissed((current) => {
      const kept = [...current].filter((key) => waiting.has(key));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [attention]);

  const isExpanded = (rootId: string) =>
    opened.has(rootId) ||
    (attentionByRoot.get(rootId) ?? []).some((key) => !dismissed.has(key));

  const setExpanded = (roots: readonly string[], expanded: boolean) => {
    const update = (ids: readonly string[], add: boolean) => {
      return (current: ReadonlySet<string>) => {
        const next = new Set(current);
        for (const id of ids) {
          if (add) next.add(id);
          else next.delete(id);
        }
        return next;
      };
    };
    setOpened(update(roots, expanded));
    setDismissed(
      update(
        roots.flatMap((id) => attentionByRoot.get(id) ?? []),
        !expanded,
      ),
    );
  };

  const allExpanded = rootIds.length > 0 && rootIds.every(isExpanded);
  return {
    hasTrees: rootIds.length > 0,
    allExpanded,
    isExpanded,
    toggle: (rootId: string) => setExpanded([rootId], !isExpanded(rootId)),
    toggleAll: () => setExpanded(rootIds, !allExpanded),
  };
}
