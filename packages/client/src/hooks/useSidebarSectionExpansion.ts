import { useCallback, useState } from "react";
import {
  loadSidebarSectionExpansion,
  saveSidebarSectionExpansion,
  type SidebarSectionKey,
} from "../components/sidebarSectionExpansion";

/** Which sidebar sections are open, saved in this browser as they change. */
export function useSidebarSectionExpansion() {
  const [sectionExpansion, setSectionExpansion] = useState(
    loadSidebarSectionExpansion,
  );

  const setSidebarSectionExpanded = useCallback(
    (
      section: SidebarSectionKey,
      update: boolean | ((current: boolean) => boolean),
    ) => {
      setSectionExpansion((current) => {
        const nextValue =
          typeof update === "function" ? update(current[section]) : update;
        const next = { ...current, [section]: nextValue };
        saveSidebarSectionExpansion(next);
        return next;
      });
    },
    [],
  );

  const toggleSidebarGroupExpanded = useCallback((groupKey: string) => {
    setSectionExpansion((current) => {
      const collapsed = new Set(current.collapsedGroups);
      if (!collapsed.delete(groupKey)) collapsed.add(groupKey);
      const next = { ...current, collapsedGroups: [...collapsed] };
      saveSidebarSectionExpansion(next);
      return next;
    });
  }, []);

  return {
    sectionExpansion,
    setSidebarSectionExpanded,
    toggleSidebarGroupExpanded,
  };
}
