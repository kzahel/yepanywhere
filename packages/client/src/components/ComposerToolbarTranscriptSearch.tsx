import type { Dispatch, SetStateAction } from "react";
import type { SessionToolbarVisibility } from "../hooks/useSessionToolbarPresence";
import type { useI18n } from "../i18n";
import { requestSessionIsearchOpen } from "../lib/sessionIsearchGuide";
import type { ToolbarShortcutsControl } from "./ComposerToolbarShortcutsHelp";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

export function ToolbarTranscriptSearchButton({
  t,
  className,
  menu = false,
  visibility,
  shortcutsControl,
  setBottomOverflowOpen,
  toolbarControlMarker,
}: Pick<ToolbarControlPlacement, "toolbarControlMarker"> & {
  t: ToolbarTranslate;
  className: string;
  menu?: boolean;
  visibility: SessionToolbarVisibility;
  shortcutsControl: ToolbarShortcutsControl;
  setBottomOverflowOpen: Dispatch<SetStateAction<boolean>>;
}) {
  if (!visibility.transcriptSearch) {
    return null;
  }
  return (
    <button
      type="button"
      className={className}
      {...toolbarControlMarker("transcriptSearch")}
      onClick={() => {
        setBottomOverflowOpen(false);
        requestSessionIsearchOpen();
      }}
      aria-label={t("toolbarTranscriptSearch")}
      aria-pressed={menu ? undefined : shortcutsControl.isearchScope !== null}
      title={t("toolbarTranscriptSearch")}
      role={menu ? "menuitem" : undefined}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-4-4" />
      </svg>
    </button>
  );
}
