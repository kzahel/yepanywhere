import { useCallback, useMemo, useRef, useState } from "react";
import type { InboxItem } from "../api/inbox";
import {
  type InboxTreeGroup,
  type InboxTreeSections,
  withoutChildren,
} from "../lib/inboxHierarchy";
import type { InboxSection } from "../lib/inboxSections";

type Group = InboxTreeGroup<InboxItem>;
type Sections = InboxTreeSections<InboxItem>;

interface Placement {
  section: InboxSection;
  index: number;
  group: Group;
}

function findPlacement(
  sections: Sections,
  sessionId: string,
): Placement | null {
  for (const [section, groups] of Object.entries(sections)) {
    const index = groups.findIndex(({ root }) => root.sessionId === sessionId);
    if (index >= 0)
      return { section: section as InboxSection, index, group: groups[index]! };
  }
  return null;
}

const isTreeCard = (group: Group) =>
  group.children.length > 0 || !!group.keepTreeCard;

/**
 * `sections` with one card kept where it was, showing live rows only. It also
 * stays a tree card, or a plain one, since changing between them rebuilds it.
 */
function holdPlacement(
  sections: Sections,
  held: Placement,
  current: Placement | null,
): Sections {
  const asTree = isTreeCard(held.group);
  if (current?.section === held.section && isTreeCard(current.group) === asTree)
    return sections;
  const group = asTree
    ? {
        ...(current?.group ?? withoutChildren(held.group)),
        keepTreeCard: true,
      }
    : withoutChildren(current?.group ?? held.group);
  const sessionId = held.group.root.sessionId;
  const result = { ...sections };
  if (current)
    result[current.section] = result[current.section].filter(
      ({ root }) => root.sessionId !== sessionId,
    );
  const target = [...result[held.section]];
  target.splice(held.index, 0, group);
  result[held.section] = target;
  return result;
}

/**
 * Keeps the card whose title is being edited in place. A live update that
 * moves a card between sections remounts it, which would drop the typed title
 * and focus, so the move waits until the rename ends. The hold covers live
 * updates only: another `view` (host, layout or filters) shows its own rows.
 *
 * `withdrawnId` names the held card when Inbox no longer lists it as one. Only
 * its rename is kept, so nothing else may act on it.
 */
export function useInboxRenameHold(sections: Sections, view: string) {
  const [held, setHeld] = useState<(Placement & { view: string }) | null>(null);
  const holding = held?.view === view ? held : null;
  const { shown, withdrawnId } = useMemo(() => {
    if (!holding) return { shown: sections, withdrawnId: null };
    const { sessionId } = holding.group.root;
    const current = findPlacement(sections, sessionId);
    return {
      shown: holdPlacement(sections, holding, current),
      withdrawnId: current ? null : sessionId,
    };
  }, [sections, holding]);
  const latest = useRef({ shown, view });
  latest.current = { shown, view };

  const onRenamingChange = useCallback(
    (sessionId: string, renaming: boolean) => {
      if (renaming) {
        const placement = findPlacement(latest.current.shown, sessionId);
        setHeld(placement && { ...placement, view: latest.current.view });
      } else {
        setHeld((current) =>
          current?.group.root.sessionId === sessionId ? null : current,
        );
      }
    },
    [],
  );

  return {
    sections: shown,
    holding: holding !== null,
    withdrawnId,
    onRenamingChange,
  };
}
