import { useCallback, useMemo, useRef, useState } from "react";
import type { InboxItem } from "../api/inbox";
import type { InboxTreeGroup, InboxTreeSections } from "../lib/inboxHierarchy";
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

/**
 * `sections` with one card kept where it was. The card must also keep or lack
 * its children as before: gaining the first or losing the last one rebuilds it.
 */
function holdPlacement(sections: Sections, held: Placement): Sections {
  const sessionId = held.group.root.sessionId;
  const current = findPlacement(sections, sessionId);
  const sameShape =
    current &&
    current.group.children.length > 0 === held.group.children.length > 0;
  if (sameShape && current.section === held.section) return sections;
  let group = held.group;
  if (current) {
    group = sameShape
      ? current.group
      : {
          ...current.group,
          children: held.group.children,
          childCounts: held.group.childCounts,
          hiddenChildCount: held.group.hiddenChildCount,
        };
  }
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
 */
export function useInboxRenameHold(sections: Sections, view: string) {
  const [held, setHeld] = useState<(Placement & { view: string }) | null>(null);
  const holding = held?.view === view ? held : null;
  const shown = useMemo(
    () => (holding ? holdPlacement(sections, holding) : sections),
    [sections, holding],
  );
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

  return { sections: shown, holding: holding !== null, onRenamingChange };
}
