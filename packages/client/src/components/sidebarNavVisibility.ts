import {
  DEVICE_BRIDGE_CAPABILITY,
  DEVICE_BRIDGE_DOWNLOAD_CAPABILITY,
  SERVER_CAPABILITIES,
  type ServerCapabilitySource,
  serverHasCapability,
} from "@yep-anywhere/shared";

/** The sidebar navigation entries that not every reader or server has. */
export interface SidebarNavVisibility {
  media: boolean;
  issues: boolean;
  bangHistory: boolean;
  devices: boolean;
  agents: boolean;
  routers: boolean;
}

/**
 * Which optional entries to show. Hiding them from a limited user is
 * cosmetic; the server refuses the same operations either way
 * (topics/limited-users.md § Delivery v1).
 */
export function sidebarNavVisibility({
  isLimitedUser,
  versionInfo,
  pathname,
  basePath,
  mediaGalleryEnabled,
  issuesEnabled,
  bangHistoryVisible,
  routerDashboardSidebarEnabled,
}: {
  isLimitedUser: boolean;
  versionInfo: ServerCapabilitySource | null | undefined;
  pathname: string;
  basePath: string;
  mediaGalleryEnabled: boolean;
  issuesEnabled: boolean;
  bangHistoryVisible: boolean;
  routerDashboardSidebarEnabled: boolean;
}): SidebarNavVisibility {
  const supportsRouterNav = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.agentAuthRouter.name,
  );
  const isOnRoutersRoute =
    pathname === "/routers" || pathname === `${basePath}/routers`;
  const showRouterNav =
    !isLimitedUser &&
    supportsRouterNav &&
    (routerDashboardSidebarEnabled || isOnRoutersRoute);

  const supportsDeviceBridgeNav =
    serverHasCapability(versionInfo, DEVICE_BRIDGE_CAPABILITY) ||
    serverHasCapability(versionInfo, DEVICE_BRIDGE_DOWNLOAD_CAPABILITY);

  return {
    media: mediaGalleryEnabled,
    issues: issuesEnabled && !isLimitedUser,
    bangHistory: bangHistoryVisible && !isLimitedUser,
    devices: supportsDeviceBridgeNav && !isLimitedUser,
    agents: !isLimitedUser,
    routers: showRouterNav,
  };
}
