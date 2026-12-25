import { useEffect, useRef, useState } from "react";
import type { ClientSummarySourceKey } from "../lib/clientSourceIdentity";
import { pendingSessionCreation } from "../lib/sessionCreation";
import { sessionViewerResourceHref } from "../lib/sessionViewerUrl";
import { useActingPrincipal } from "./useActingPrincipal";

/**
 * The session page's stake in a session it is creating: the key its pending
 * creation is stored under, a token for the view a send started from (so a
 * late receipt acts only while that view is still showing), and the
 * creation left to recover.
 */
export function useSessionCreationView({
  clientSummarySourceKey,
  sessionDraftKey,
  progressiveRenderPauseSignal,
}: {
  clientSummarySourceKey: ClientSummarySourceKey;
  sessionDraftKey: string;
  progressiveRenderPauseSignal:
    | { readonly current: boolean; readonly activationVersion?: number }
    | undefined;
}) {
  const { principal: creationPrincipal, resolved: creationPrincipalResolved } =
    useActingPrincipal();
  const creationKey = `ya-session-creation:${clientSummarySourceKey}:${creationPrincipal.username}:${sessionDraftKey}`;
  const creationOwner = useRef({ active: true, key: creationKey });
  creationOwner.current.key = creationKey;
  const captureCreationView = () => ({
    key: creationKey,
    href: sessionViewerResourceHref(window.location.href),
    // A native-label replace changes React Router's key, but keeps this entry.
    historyIndex: window.history.state?.idx,
    activation: progressiveRenderPauseSignal?.activationVersion,
  });
  const ownsCreationView = (token: ReturnType<typeof captureCreationView>) =>
    creationOwner.current.active &&
    creationOwner.current.key === token.key &&
    !progressiveRenderPauseSignal?.current &&
    progressiveRenderPauseSignal?.activationVersion === token.activation &&
    sessionViewerResourceHref(window.location.href) === token.href &&
    window.history.state?.idx === token.historyIndex;

  useEffect(() => {
    creationOwner.current.active = true;
    return () => {
      creationOwner.current.active = false;
    };
  }, []);
  const [creationRecovery, setCreationRecovery] = useState<{
    key: string;
    requestId: string;
    accepted?: boolean;
  } | null>(null);
  useEffect(() => {
    const pending = pendingSessionCreation(creationKey);
    setCreationRecovery(
      pending
        ? {
            key: creationKey,
            requestId: pending.requestId,
            accepted: Boolean(pending.receipt),
          }
        : null,
    );
  }, [creationKey]);
  return {
    creationPrincipal,
    creationPrincipalResolved,
    creationKey,
    captureCreationView,
    ownsCreationView,
    creationRecovery,
    setCreationRecovery,
  };
}
