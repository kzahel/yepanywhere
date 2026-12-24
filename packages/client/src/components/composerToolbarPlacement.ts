import type {
  SessionToolbarVisibilityKey,
  ToolbarNarrowingPriority,
} from "../hooks/useSessionToolbarPresence";

export interface ToolbarControlMarker {
  "data-session-toolbar-priority": ToolbarNarrowingPriority;
  "data-session-toolbar-control"?: SessionToolbarVisibilityKey;
  "data-session-toolbar-special-context"?: "true";
}
