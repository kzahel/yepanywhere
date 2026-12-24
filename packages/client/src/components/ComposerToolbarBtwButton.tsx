import type { SessionToolbarVisibility } from "../hooks/useSessionToolbarPresence";
import type { ToolbarActionsControl } from "./composerToolbarActions";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";

export function ToolbarBtwButton({
  className,
  menu = false,
  visibility,
  actionsControl,
  toolbarControlMarker,
}: Pick<ToolbarControlPlacement, "toolbarControlMarker"> & {
  className: string;
  menu?: boolean;
  visibility: SessionToolbarVisibility;
  actionsControl: ToolbarActionsControl;
}) {
  if (!visibility.btw || !actionsControl.btw) {
    return null;
  }
  return (
    <button
      type="button"
      className={className}
      {...toolbarControlMarker("btw")}
      onClick={actionsControl.btw.onClick}
      disabled={actionsControl.disabled || actionsControl.voiceDisabled}
      aria-label={actionsControl.btw.title}
      aria-pressed={actionsControl.btw.pressed}
      title={actionsControl.btw.title}
      role={menu ? "menuitem" : undefined}
    >
      /btw
    </button>
  );
}
