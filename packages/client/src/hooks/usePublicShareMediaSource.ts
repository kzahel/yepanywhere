import { useMemo } from "react";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import type { LocalMediaSource } from "../lib/localMediaSource";
import { publicShareMediaSource } from "../lib/publicShareMedia";

/**
 * The media source to read written paths through: the caller's own, or the
 * share being viewed. Undefined outside a share, where the app's routes serve.
 */
export function usePublicShareMediaSource(
  own?: LocalMediaSource,
): LocalMediaSource | undefined {
  const share = usePublicShareContext();
  const shared = useMemo(
    () => (share ? publicShareMediaSource(share) : undefined),
    [share],
  );
  return own ?? shared;
}
