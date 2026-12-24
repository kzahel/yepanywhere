import { type ReactNode, useEffect, useMemo } from "react";
import { ClientSummarySourceBinding } from "../contexts/ClientSummarySourceBinding";
import {
  HostIdentityProvider,
  useHostIdentity,
} from "../contexts/HostIdentityContext";
import { InboxProvider } from "../contexts/InboxContext";
import {
  RemoteConnectionContext,
  type RemoteConnectionState,
} from "../contexts/RemoteConnectionContext";
import { SchemaValidationProvider } from "../contexts/SchemaValidationContext";
import { CurrentSourceRuntimeProvider } from "../contexts/CurrentSourceRuntimeProvider";
import { ToastProvider } from "../contexts/ToastContext";
import { useNeedsAttentionBadge } from "../hooks/useNeedsAttentionBadge";
import { primeProviderCache } from "../hooks/useProviders";
import { useRemoteActivityBusConnection } from "../hooks/useRemoteActivityBusConnection";
import { asClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import { DemoConnection } from "./DemoConnection";
import type { DemoWorkspace } from "./demoWorkspace";

const DEMO_SOURCE_KEY = asClientSummarySourceKey("demo:alex-dev");

function refuse(): Promise<never> {
  return Promise.reject(new Error("The demo has no other hosts"));
}

/** Leaving the demo for a real server is the hosted client's host picker. */
function leaveForHostPicker(): void {
  window.location.assign("/remote/login");
}

/** Hooks the hosted client runs once a source is connected. */
function DemoConnectedContent({ children }: { children: ReactNode }) {
  useRemoteActivityBusConnection();
  const sourceKey = useClientSummarySourceKey();
  const { icon } = useHostIdentity();
  useNeedsAttentionBadge(icon ?? undefined);
  useEffect(() => {
    void primeProviderCache(sourceKey).catch(() => {
      // Consumers keep their own loading and error states.
    });
  }, [sourceKey]);
  return children;
}

/**
 * Provides the client's ordinary connected-source contexts over the in-browser
 * demo transport. Pages and components are the production ones; they see a
 * connected secure source whose requests the demo workspace answers.
 */
export function DemoApp({
  workspace,
  children,
}: {
  workspace: DemoWorkspace;
  children: ReactNode;
}) {
  const transport = useMemo(() => new DemoConnection(workspace), [workspace]);
  const value = useMemo<RemoteConnectionState>(
    () => ({
      nativeSource: {
        sourceKey: DEMO_SOURCE_KEY,
        registration: { kind: "custom", createTransport: () => transport },
      },
      switchHost: leaveForHostPicker,
      connection: transport,
      activeSourceKey: DEMO_SOURCE_KEY,
      isConnecting: false,
      isAutoResuming: false,
      error: null,
      autoResumeError: null,
      currentHostId: null,
      currentRelayUsername: null,
      currentRelayUrl: null,
      currentDirectUrl: null,
      setCurrentHostId: () => {},
      isIntentionalDisconnect: false,
      connect: refuse,
      connectViaRelay: refuse,
      disconnect: leaveForHostPicker,
      clearAutoResumeError: () => {},
      retryAutoResume: () => {},
      storedUrl: null,
      storedUsername: "alex-dev",
      hasStoredSession: true,
      resumeSession: refuse,
    }),
    [transport],
  );
  return (
    <ToastProvider>
      <RemoteConnectionContext.Provider value={value}>
        <ClientSummarySourceBinding>
          <CurrentSourceRuntimeProvider>
            <InboxProvider>
              <SchemaValidationProvider>
                <HostIdentityProvider>
                  <DemoConnectedContent>{children}</DemoConnectedContent>
                </HostIdentityProvider>
              </SchemaValidationProvider>
            </InboxProvider>
          </CurrentSourceRuntimeProvider>
        </ClientSummarySourceBinding>
      </RemoteConnectionContext.Provider>
    </ToastProvider>
  );
}
