import { Switch } from "../../components/ui/Switch";
import { useSidebarDuplicateHiding } from "../../hooks/useSidebarDuplicateHiding";
import { useSidebarNestCreatedSessions } from "../../hooks/useSidebarNestCreatedSessions";
import { useStartedSessionsRail } from "../../hooks/useStartedSessionsRail";
import { useI18n } from "../../i18n";
import { undoEntry } from "./appearanceUndo";
import { RouterSidebarSetting } from "./RouterSidebarSetting";
import { SettingsItem } from "./SettingsItem";

export function useSidebarListSettings() {
  const { sidebarDuplicateHidingEnabled, setSidebarDuplicateHidingEnabled } =
    useSidebarDuplicateHiding();
  const {
    sidebarNestCreatedSessionsEnabled,
    setSidebarNestCreatedSessionsEnabled,
  } = useSidebarNestCreatedSessions();
  const { startedSessionsRailEnabled, setStartedSessionsRailEnabled } =
    useStartedSessionsRail();

  return {
    duplicateHidingEnabled: sidebarDuplicateHidingEnabled,
    onDuplicateHidingChange: setSidebarDuplicateHidingEnabled,
    nestCreatedSessionsEnabled: sidebarNestCreatedSessionsEnabled,
    onNestCreatedSessionsChange: setSidebarNestCreatedSessionsEnabled,
    startedSessionsRailEnabled,
    onStartedSessionsRailChange: setStartedSessionsRailEnabled,
    undoEntries: [
      undoEntry(
        sidebarDuplicateHidingEnabled,
        setSidebarDuplicateHidingEnabled,
      ),
      undoEntry(
        sidebarNestCreatedSessionsEnabled,
        setSidebarNestCreatedSessionsEnabled,
      ),
      undoEntry(startedSessionsRailEnabled, setStartedSessionsRailEnabled),
    ],
  };
}

interface SidebarListSettingsProps {
  duplicateHidingEnabled: boolean;
  onDuplicateHidingChange: (enabled: boolean) => void;
  nestCreatedSessionsEnabled: boolean;
  onNestCreatedSessionsChange: (enabled: boolean) => void;
  startedSessionsRailEnabled: boolean;
  onStartedSessionsRailChange: (enabled: boolean) => void;
}

export function SidebarListSettings({
  duplicateHidingEnabled,
  onDuplicateHidingChange,
  nestCreatedSessionsEnabled,
  onNestCreatedSessionsChange,
  startedSessionsRailEnabled,
  onStartedSessionsRailChange,
}: SidebarListSettingsProps) {
  const { t } = useI18n();

  return (
    <>
      <SettingsItem
        label={t("appearanceSidebarDuplicateHidingTitle")}
        description={t("appearanceSidebarDuplicateHidingDescription")}
        doc="topics/session-list-hidden-duplicates.md#contract"
      >
        <Switch
          checked={duplicateHidingEnabled}
          aria-label={t("appearanceSidebarDuplicateHidingTitle")}
          onCheckedChange={onDuplicateHidingChange}
        />
      </SettingsItem>
      <SettingsItem
        label={t("appearanceSidebarNestCreatedSessionsTitle")}
        description={t("appearanceSidebarNestCreatedSessionsDescription")}
        doc="topics/session-relationships.md#sidebar-nesting-for-created-sessions"
        keywords={["sidebar", "nest", "subagent", "created", "children", "v0"]}
      >
        <Switch
          checked={nestCreatedSessionsEnabled}
          aria-label={t("appearanceSidebarNestCreatedSessionsTitle")}
          onCheckedChange={onNestCreatedSessionsChange}
        />
      </SettingsItem>
      <SettingsItem
        label={t("appearanceStartedSessionsRailTitle")}
        description={t("appearanceStartedSessionsRailDescription")}
        doc="topics/session-relationships.md#sidebar-nesting-for-created-sessions"
        keywords={["subagent", "created", "children", "boss", "v0"]}
      >
        <Switch
          checked={startedSessionsRailEnabled}
          aria-label={t("appearanceStartedSessionsRailTitle")}
          onCheckedChange={onStartedSessionsRailChange}
        />
      </SettingsItem>
      <RouterSidebarSetting />
    </>
  );
}
