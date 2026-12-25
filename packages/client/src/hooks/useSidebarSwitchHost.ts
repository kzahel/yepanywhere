import { useCallback, useState } from "react";
import type { NavigateFunction } from "react-router-dom";
import {
  recentRelayHosts,
  type SwitchableRelayHost,
} from "../components/SwitchHostMenu";
import type { RemoteConnectionState } from "../contexts/RemoteConnectionContext";
import { buildFrontendReloadUrl } from "../lib/frontendReload";
import { getRelayBasePath } from "../lib/remoteRoutePaths";
import { markSwitchHostReload } from "../lib/switchHostReload";

/** Leaving the current remote host: the picker, or a recent host by route. */
export function useSidebarSwitchHost(
  remoteConnection: RemoteConnectionState | null,
  navigate: NavigateFunction,
  onNavigate: () => void,
) {
  // Disconnect, cache-bust this document, then open the host picker after
  // reload. Reloading /login can leave a session-pinned installed window.
  const handleSwitchHost = () => {
    if (remoteConnection?.switchHost) {
      remoteConnection.switchHost();
      return;
    }
    remoteConnection?.disconnect();
    markSwitchHostReload();
    window.location.replace(
      buildFrontendReloadUrl(window.location.href, String(Date.now())),
    );
  };

  // Browser relay connections list recent hosts on right-click/hold; the
  // native shell owns its own host list behind switchHost.
  const [switchHostMenu, setSwitchHostMenu] = useState<{
    anchor: HTMLElement;
    hosts: SwitchableRelayHost[];
  } | null>(null);
  const currentRelayUsername = remoteConnection?.currentRelayUsername ?? null;
  const handleOpenSwitchHostMenu =
    currentRelayUsername && !remoteConnection?.switchHost
      ? (anchor: HTMLElement) =>
          setSwitchHostMenu({
            anchor,
            hosts: recentRelayHosts(currentRelayUsername),
          })
      : undefined;
  const closeSwitchHostMenu = useCallback(() => setSwitchHostMenu(null), []);
  const handlePickRecentHost = (host: SwitchableRelayHost) => {
    onNavigate();
    void navigate(`${getRelayBasePath(host.relayUsername)}/projects`);
  };

  return {
    available: remoteConnection !== null,
    handleSwitchHost,
    switchHostMenu,
    handleOpenSwitchHostMenu,
    closeSwitchHostMenu,
    handlePickRecentHost,
  };
}

export type SidebarSwitchHost = ReturnType<typeof useSidebarSwitchHost>;
