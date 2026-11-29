import { usePublicShareContext } from "../contexts/PublicShareContext";
import { usePublicShareStatus } from "./usePublicShareStatus";

/**
 * Whether an authenticated view may offer to copy or mint a public file share
 * link now, based on the public-share creation status.
 * Call it only where such an action is about to be shown, since it reads the
 * authenticated public-share status.
 */
export function usePublicFileSharesCreatable(): boolean {
  const publicShare = usePublicShareContext();
  const { status } = usePublicShareStatus();
  return publicShare === null && status?.canCreate === true;
}
