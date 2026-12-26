import { useMemo } from "react";
import { toBrowserAppHref } from "../lib/appHref";
import { isRemoteClient } from "../lib/connection";
import type { FleetViewer } from "../lib/fleetSessionUrl";
import { useRemoteBasePath } from "./useRemoteBasePath";

/** How this tab reaches its server, for links to sessions on paired servers. */
export function useFleetViewer(): FleetViewer {
  const basePath = useRemoteBasePath();
  return useMemo(
    () => ({
      basePath,
      origin: window.location.origin,
      // Only the hosted client build routes `/-/relay/<user>`.
      servesRelayRoutes: isRemoteClient(),
      browserPath: (path: string) => toBrowserAppHref(path),
    }),
    [basePath],
  );
}
