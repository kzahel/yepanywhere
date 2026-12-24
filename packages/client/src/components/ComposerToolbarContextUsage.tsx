import type { SessionToolbarVisibility } from "../hooks/useSessionToolbarPresence";
import type { ToolbarActionsControl } from "./composerToolbarActions";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import { ContextThresholdQuickEdit } from "./ContextThresholdQuickEdit";

export function ToolbarContextUsage({
  className,
  visibility,
  actionsControl,
  toolbarControlMarker,
}: Pick<ToolbarControlPlacement, "toolbarControlMarker"> & {
  className: string;
  visibility: SessionToolbarVisibility;
  actionsControl: ToolbarActionsControl;
}) {
  if (!visibility.contextUsage || !actionsControl.contextUsage) {
    return null;
  }
  return (
    <span
      className={className}
      data-context-toolbar-control
      {...toolbarControlMarker("contextUsage", true)}
    >
      <ContextThresholdQuickEdit
        usage={actionsControl.contextUsage}
        model={actionsControl.contextModel}
        provider={actionsControl.contextProvider}
        contextWindow={actionsControl.contextWindow}
        sessionId={actionsControl.contextSessionId}
        size={16}
      />
    </span>
  );
}
