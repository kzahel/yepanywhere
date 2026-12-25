import {
  type ProviderName,
  SERVER_CAPABILITIES,
  type SessionSandboxLevel,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { type Dispatch, useEffect } from "react";
import type { NewSessionOptionsAction } from "../lib/newSessionOptionsState";
import type { PermissionMode } from "../types";
import { useMachineControlStatus } from "./useMachineControlStatus";
import type { useVersion } from "./useVersion";

/** Whether a new session may use installed Machine Control, and will. */
export function useNewSessionMachineControl({
  versionInfo,
  launch,
  selectedProvider,
  sandboxLevel,
  permissionMode,
  choice,
  dispatchOptions,
}: {
  versionInfo: ReturnType<typeof useVersion>["version"];
  /** A fixed launch (fork, handoff), which never uses machine control. */
  launch: object | undefined;
  selectedProvider: ProviderName | null;
  /** The sandbox and permission mode the launch will actually use. */
  sandboxLevel: SessionSandboxLevel;
  permissionMode: PermissionMode;
  choice: boolean | null;
  dispatchOptions: Dispatch<NewSessionOptionsAction>;
}) {
  const installedMachineControlCapable = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.installedMachineControl.name,
  );
  const machineControlEligible =
    installedMachineControlCapable &&
    sandboxLevel === "none" &&
    !launch &&
    permissionMode !== "plan" &&
    (selectedProvider === "codex"
      ? permissionMode === "bypassPermissions"
      : ["claude", "claude-gateway", "claude-ollama"].includes(
          selectedProvider ?? "",
        ));
  const { status } = useMachineControlStatus(machineControlEligible);
  const machineControlAvailable = machineControlEligible && status.available;
  // The choice made here, else the server's default for eligible launches.
  const machineControlSelected =
    machineControlAvailable && (choice ?? status.enabled);
  // A queued session carries no choice, so it starts with the server default.
  const machineControlQueueBlocked =
    machineControlAvailable && machineControlSelected !== status.enabled;
  // Until readiness is known the launch says nothing and the server decides.
  const supportsInstalledMachineControl =
    installedMachineControlCapable && (status.known || !machineControlEligible);
  useEffect(() => {
    if (!machineControlEligible)
      dispatchOptions({
        type: "choose",
        field: "machineControlChoice",
        value: null,
      });
  }, [dispatchOptions, machineControlEligible]);
  return {
    machineControlEligible,
    machineControlAvailable,
    machineControlSelected,
    machineControlQueueBlocked,
    supportsInstalledMachineControl,
  };
}
