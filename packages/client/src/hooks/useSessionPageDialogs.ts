import { useCallback, useRef, useState } from "react";
import type { SessionModelPanelTab } from "../components/ModelSwitchModal";

/** Which of the session page's menus and pop-ups are open. */
export function useSessionPageDialogs() {
  // Recent sessions dropdown state
  const [showRecentSessions, setShowRecentSessions] = useState(false);
  const titleRowRef = useRef<HTMLDivElement>(null);
  const [showProjectSettingsModal, setShowProjectSettingsModal] =
    useState(false);
  const [showRecapModal, setShowRecapModal] = useState(false);
  const [showModelSwitchModal, setShowModelSwitchModal] = useState(false);
  const [modelPanelInitialTab, setModelPanelInitialTab] =
    useState<SessionModelPanelTab>("model");
  const openSessionInfo = useCallback(() => {
    setShowRecentSessions(false);
    setModelPanelInitialTab("info");
    setShowModelSwitchModal(true);
  }, []);
  const [showHandoffModal, setShowHandoffModal] = useState(false);
  return {
    showRecentSessions,
    setShowRecentSessions,
    titleRowRef,
    showProjectSettingsModal,
    setShowProjectSettingsModal,
    showRecapModal,
    setShowRecapModal,
    showModelSwitchModal,
    setShowModelSwitchModal,
    modelPanelInitialTab,
    setModelPanelInitialTab,
    openSessionInfo,
    showHandoffModal,
    setShowHandoffModal,
  };
}
