import type {
  SessionToolbarVisibilityKey,
  ToolbarNarrowingPriority,
} from "../hooks/useSessionToolbarPresence";

export interface ToolbarControlMarker {
  "data-session-toolbar-priority": ToolbarNarrowingPriority;
  "data-session-toolbar-control"?: SessionToolbarVisibilityKey;
  "data-session-toolbar-special-context"?: "true";
}

/** How a control marks itself and which of its two presentations shows. */
export interface ToolbarControlPlacement {
  toolbarControlMarker: (
    key: SessionToolbarVisibilityKey,
    hasSpecialContextAction?: boolean,
  ) => ToolbarControlMarker;
  inlineTierClass: (
    key: SessionToolbarVisibilityKey,
    ...extra: (string | undefined)[]
  ) => string;
  menuTierClass: (
    key: SessionToolbarVisibilityKey,
    ...extra: (string | undefined)[]
  ) => string;
  isPriorityCollapsible: (key: SessionToolbarVisibilityKey) => boolean;
}
