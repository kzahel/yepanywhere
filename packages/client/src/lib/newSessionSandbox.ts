import type { ProviderName, SessionSandboxLevel } from "@yep-anywhere/shared";
import type { TranslationFn } from "../i18n";
import { providerSupportsLocalSessionSandbox } from "./providerCapabilities";
import {
  describeUnavailableSessionSandbox,
  serverHasAvailableSessionSandbox,
  type SessionSandboxAvailabilitySource,
} from "./sessionSandboxAvailability";

/** What a new session's sandbox choice comes to on this host and provider. */
export function resolveNewSessionSandbox({
  versionInfo,
  limited,
  selectedProvider,
  sandboxLevel,
  sandboxNetworkFirewall,
  t,
}: {
  versionInfo: SessionSandboxAvailabilitySource | null | undefined;
  /** The acting principal is a limited user, whose sandbox is fixed. */
  limited: boolean;
  selectedProvider: ProviderName | null;
  sandboxLevel: SessionSandboxLevel;
  sandboxNetworkFirewall: boolean;
  t: TranslationFn;
}) {
  const supportsSessionSandboxing =
    serverHasAvailableSessionSandbox(versionInfo);
  const canConfigureSessionSandbox =
    supportsSessionSandboxing &&
    providerSupportsLocalSessionSandbox(selectedProvider);
  // Where the toggle would sit, say what keeps a supported host from offering
  // it; a limited user cannot change the host, and its fixed launch says so.
  const sessionSandboxUnavailableReason =
    !supportsSessionSandboxing &&
    !limited &&
    providerSupportsLocalSessionSandbox(selectedProvider)
      ? describeUnavailableSessionSandbox(versionInfo, t)
      : null;
  const effectiveSandboxLevel: SessionSandboxLevel = limited
    ? "project-write"
    : canConfigureSessionSandbox
      ? sandboxLevel
      : "none";
  // The firewall is part of the sandbox a limited user cannot clear; the server
  // refuses a limited launch that turns it off.
  const effectiveSandboxNetworkFirewall =
    effectiveSandboxLevel === "project-write" &&
    (limited || sandboxNetworkFirewall);
  // Open local access does not block the sandbox; it earns a standing warning.
  const sandboxLocalAuthOpen =
    effectiveSandboxLevel === "project-write" &&
    versionInfo?.sessionSandboxing?.localAuthEnforced === false;
  return {
    supportsSessionSandboxing,
    canConfigureSessionSandbox,
    sessionSandboxUnavailableReason,
    effectiveSandboxLevel,
    effectiveSandboxNetworkFirewall,
    sandboxLocalAuthOpen,
  };
}
