import type { NativeSessionBinding } from "./native-session-binding.js";
import type { ProcessLifecycleState } from "./process-lifecycle-state.js";
import type { ProcessViewerLifecycle } from "./ProcessViewerLifecycle.js";

/** Whether one process can still take input, and why not once it cannot. */
export class ProcessInputAdmission {
  /** The provider iterator has ended or is being torn down. */
  streamEnded = false;

  /** Set synchronously when transport/spawn fails to prevent race with queueMessage */
  transportFailed = false;

  constructor(
    private readonly host: { readonly isProcessAlive: boolean | undefined },
    private readonly lifecycle: Pick<ProcessLifecycleState, "state">,
    private readonly nativeBinding: Pick<NativeSessionBinding, "settled">,
    private readonly viewerLifecycle: Pick<
      ProcessViewerLifecycle,
      "isDetachingForServerReload" | "hasUnverifiedProviderOwnership"
    >,
    private readonly managedIdentity:
      | { assertInputAdmission(): void }
      | undefined,
  ) {}

  rejectionError(): string | null {
    if (this.managedIdentity && this.streamEnded) {
      return "Process provider stream has ended";
    }
    try {
      this.managedIdentity?.assertInputAdmission();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (this.viewerLifecycle.isDetachingForServerReload) {
      return "Process is detaching for server reload";
    }
    if (this.viewerLifecycle.hasUnverifiedProviderOwnership) {
      return "Process provider teardown is in progress or unverified";
    }
    if (this.lifecycle.state.type === "terminated") {
      return `Process terminated: ${this.lifecycle.state.reason}`;
    }
    // Message-driven providers may report false before their first input
    // creates the child. Require an established owner before using that signal.
    if (this.nativeBinding.settled && this.host.isProcessAlive === false) {
      return "Process terminated: provider process is no longer alive";
    }
    if (this.transportFailed) {
      // Terminated in all but state while its failure notice publishes; say
      // so, since clients resume a session whose process is terminated.
      return "Process terminated: provider transport failed";
    }
    return null;
  }
}
