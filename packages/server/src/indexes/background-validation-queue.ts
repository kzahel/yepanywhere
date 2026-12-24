interface BackgroundValidation {
  /** One scope/options variant; at most one is pending per key. */
  key: string;
  /** The mutable index the validation writes; never validated twice at once. */
  scope: string;
  run: () => Promise<void>;
  onError: (error: unknown) => void;
}

/**
 * Runs background validations for different scopes side by side, so one slow
 * store cannot hold back the rest. Variants of one scope share a mutable index
 * and take turns. The scope limit keeps a burst of stale-served requests from
 * stampeding the filesystem.
 */
export class BackgroundValidationQueue {
  /** Waiting or running keys; each leaves when its validation settles. */
  private readonly keys = new Set<string>();
  private readonly waiting: BackgroundValidation[] = [];
  private readonly activeScopes = new Set<string>();

  constructor(private readonly maxConcurrentScopes: number) {}

  enqueue(validation: BackgroundValidation): void {
    if (this.keys.has(validation.key)) return;
    this.keys.add(validation.key);
    this.waiting.push(validation);
    this.startReady();
  }

  private startReady(): void {
    let index = 0;
    while (
      index < this.waiting.length &&
      this.activeScopes.size < this.maxConcurrentScopes
    ) {
      const validation = this.waiting[index]!;
      if (this.activeScopes.has(validation.scope)) {
        index++;
        continue;
      }
      this.waiting.splice(index, 1);
      this.activeScopes.add(validation.scope);
      // Start after the caller has built its response from the current index.
      void Promise.resolve()
        .then(validation.run)
        .catch(validation.onError)
        .finally(() => {
          this.keys.delete(validation.key);
          this.activeScopes.delete(validation.scope);
          this.startReady();
        });
    }
  }
}
