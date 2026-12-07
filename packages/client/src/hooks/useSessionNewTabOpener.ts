import { useCallback, useMemo } from "react";
import { toBrowserAppHref } from "../lib/appHref";
import { relayRouteHostHref } from "../lib/relayRouteHost";

/**
 * Opens session links in a new tab. A new tab has no history state, so a
 * saved host id in `linkState` travels as the relay route's `?host=`.
 */
export function useSessionNewTabOpener(linkState: unknown) {
  const open = useCallback(
    (href: string) =>
      window.open(
        toBrowserAppHref(relayRouteHostHref(href, linkState)),
        "_blank",
        "noopener",
      ),
    [linkState],
  );
  return useMemo(
    () => ({
      open,
      /** A middle-click handler opening `href` in a new tab. */
      onAuxClick: (href: string) => (e: React.MouseEvent<HTMLElement>) => {
        if (e.button !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        open(href);
      },
    }),
    [open],
  );
}
