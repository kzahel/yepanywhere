import {
  type NativeSessionId,
  parseNativeSessionId,
} from "@yep-anywhere/shared";

export class NativeSessionBindingError extends Error {}

/**
 * The provider's own session id for one process: bound once, then checked,
 * never changed. Waiters settle when the provider reports it or can no longer.
 */
export class NativeSessionBinding {
  /** The bound id; undefined until the provider names its session. */
  private nativeSessionId: NativeSessionId | undefined;
  private reported = false;
  readonly settlement: Promise<string>;
  private resolveProviderSessionIdSettlement: ((id: string) => void) | null =
    null;
  private rejectProviderSessionIdSettlement: ((error: Error) => void) | null =
    null;

  constructor(
    private readonly managedIdentity:
      | { bindNative(id: NativeSessionId): void }
      | undefined,
    initializedSessionId: string | undefined,
  ) {
    this.settlement = new Promise((resolve, reject) => {
      this.resolveProviderSessionIdSettlement = resolve;
      this.rejectProviderSessionIdSettlement = reject;
    });
    void this.settlement.catch(() => undefined);
    if (initializedSessionId) {
      this.bind(initializedSessionId);
      this.report(initializedSessionId);
    }
  }

  get id(): NativeSessionId | undefined {
    return this.nativeSessionId;
  }

  /** Whether the provider has reported the canonical session id for this run. */
  get settled(): boolean {
    return this.reported;
  }

  /** The provider's init named the session, so waiters can proceed. */
  report(id: string): void {
    this.reported = true;
    this.resolveProviderSessionId(id);
  }

  bind(value: string): void {
    let nativeId: NativeSessionId;
    try {
      nativeId = parseNativeSessionId(value);
    } catch {
      throw new NativeSessionBindingError(
        "Provider reported an invalid native session id",
      );
    }
    if (this.nativeSessionId && this.nativeSessionId !== nativeId) {
      throw new NativeSessionBindingError(
        "Provider changed an established native session id",
      );
    }
    // A repeated init still crosses the attempt fence; it must not revive a
    // deleted/retried session. No control-store call occurs on token deltas.
    this.managedIdentity?.bindNative(nativeId);
    this.nativeSessionId = nativeId;
  }

  /**
   * Wait for provider init to report its canonical session id. The retained
   * settlement prevents a caller from missing an earlier startup failure.
   */
  wait(timeoutMs = 60_000): Promise<string> {
    return new Promise((resolve, reject) => {
      let settled = false;

      const finish = (result: { id: string } | { error: Error }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if ("id" in result) {
          resolve(result.id);
        } else {
          reject(result.error);
        }
      };

      const timeout = setTimeout(
        () =>
          finish({
            error: new Error(
              `Timed out waiting ${timeoutMs}ms for provider session id`,
            ),
          }),
        timeoutMs,
      );
      timeout.unref?.();

      void this.settlement.then(
        (id) => finish({ id }),
        (error) => finish({ error }),
      );
    });
  }

  private resolveProviderSessionId(id: string): void {
    this.resolveProviderSessionIdSettlement?.(id);
    this.resolveProviderSessionIdSettlement = null;
    this.rejectProviderSessionIdSettlement = null;
  }

  reject(error: Error): void {
    this.rejectProviderSessionIdSettlement?.(error);
    this.resolveProviderSessionIdSettlement = null;
    this.rejectProviderSessionIdSettlement = null;
  }
}
