import { useMemo } from "react";
import { getPublicShareInitialPrompt } from "../lib/sessionPublicSharePrompt";
import type { useSession } from "./useSession";
import { usePublicShareStatus } from "./usePublicShareStatus";
import type { useServerSettings } from "./useServerSettings";

/** What this user may do with public shares of one session. */
export function useSessionPublicShare({
  serverSettings,
  canUseBearerGrants,
  messages,
}: {
  serverSettings: ReturnType<typeof useServerSettings>["settings"];
  canUseBearerGrants: boolean;
  messages: ReturnType<typeof useSession>["messages"];
}) {
  const publicSharesEnabled =
    (serverSettings?.publicSharesEnabled ?? false) && canUseBearerGrants;
  const { status: publicShareGlobalStatus } = usePublicShareStatus({
    poll: publicSharesEnabled,
  });
  const publicShareInitialPrompt = useMemo(
    () => getPublicShareInitialPrompt(messages),
    [messages],
  );
  const canCreatePublicShares = publicShareGlobalStatus?.canCreate ?? false;
  const publicShareManagementAvailable = canUseBearerGrants;
  const publicShareActionAvailable =
    publicShareManagementAvailable || canCreatePublicShares;
  return {
    canCreatePublicShares,
    publicShareActionAvailable,
    publicShareGlobalStatus,
    publicShareInitialPrompt,
    publicShareManagementAvailable,
    publicSharesEnabled,
  };
}
