import { useEffect, useMemo, useState } from "react";
import type { InboxItem } from "../api/inbox";
import type { InboxTreeGroup, InboxTreeSections } from "../lib/inboxHierarchy";

/** A tree's children that need attention, which open it. */
function attentionChildren(group: InboxTreeGroup<InboxItem>): string[] {
  return group.children
    .filter((child) => child.status === "attention")
    .map((child) => child.item.sessionId);
}

/**
 * Which Grouped Inbox trees are open. A tree whose child needs attention opens
 * by itself. Collapsing it holds until another child needs attention, or one
 * of these does again.
 */
export function useInboxTreeExpansion(sections: InboxTreeSections<InboxItem>) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  /** Children needing attention whose tree was collapsed anyway. */
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const attentionByRoot = useMemo(
    () =>
      new Map(
        Object.values(sections)
          .flat()
          .filter((group) => group.children.length > 0)
          .map((group) => [group.root.sessionId, attentionChildren(group)]),
      ),
    [sections],
  );
  const rootIds = [...attentionByRoot.keys()];

  useEffect(() => {
    const waiting = new Set([...attentionByRoot.values()].flat());
    setDismissed((current) => {
      const kept = [...current].filter((id) => waiting.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [attentionByRoot]);

  const isExpanded = (rootId: string) =>
    opened.has(rootId) ||
    (attentionByRoot.get(rootId) ?? []).some((id) => !dismissed.has(id));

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
