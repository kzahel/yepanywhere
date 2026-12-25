import type {
  SessionToolbarPriority,
  SessionToolbarVisibilityKey,
  ToolbarNarrowingPriority,
} from "../hooks/useSessionToolbarPresence";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";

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

export type EffectiveToolbarPriority = (
  key: SessionToolbarVisibilityKey,
) => ToolbarNarrowingPriority;

/** While the file viewer shares the row, only the microphone stays pinned. */
export function createEffectiveToolbarPriority(
  controlPriority: SessionToolbarPriority,
  fileViewerActive: boolean,
): EffectiveToolbarPriority {
  return (key) => {
    const configured = controlPriority[key];
    if (fileViewerActive && configured === "pin" && key !== "microphone") {
      return "last";
    }
    return configured;
  };
}

export function createToolbarControlPlacement(
  effectivePriority: EffectiveToolbarPriority,
  hiddenControls: ReadonlySet<string>,
): ToolbarControlPlacement {
  const toolbarControlMarker = (
    key: SessionToolbarVisibilityKey,
    hasSpecialContextAction = false,
  ): ToolbarControlMarker => ({
    "data-session-toolbar-control": key,
    "data-session-toolbar-priority": effectivePriority(key),
    "data-session-toolbar-special-context": hasSpecialContextAction
      ? "true"
      : undefined,
  });
  // Module classes label measurement candidates. Individual hidden membership
  // keeps each control's inline and menu presentations mutually exclusive.
  const inlineTierClass = (
    key: SessionToolbarVisibilityKey,
    ...extra: (string | undefined)[]
  ): string =>
    [
      ...extra,
      toolbarModuleStyles.composerBottomOverflowInline,
      hiddenControls.has(key) ? toolbarModuleStyles.overflowHidden : "",
    ]
      .filter(Boolean)
      .join(" ");
  const menuTierClass = (
    key: SessionToolbarVisibilityKey,
    ...extra: (string | undefined)[]
  ): string => {
    return [
      ...extra,
      hiddenControls.has(key)
        ? toolbarModuleStyles.overflowVisible
        : toolbarModuleStyles.overflowHidden,
    ]
      .filter(Boolean)
      .join(" ");
  };
  const isPriorityCollapsible = (key: SessionToolbarVisibilityKey): boolean =>
    effectivePriority(key) !== "pin";

  return {
    toolbarControlMarker,
    inlineTierClass,
    menuTierClass,
    isPriorityCollapsible,
  };
}
