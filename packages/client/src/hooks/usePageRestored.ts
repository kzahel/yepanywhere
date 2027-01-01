import { useEffect, useRef } from "react";

/**
 * Runs when the browser brings this page back from its back/forward cache.
 * Leaving the page ended its streams, so a URL one of them served is dead.
 */
export function usePageRestored(onRestored: () => void): void {
  const onRestoredRef = useRef(onRestored);
  onRestoredRef.current = onRestored;
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onRestoredRef.current();
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);
}
