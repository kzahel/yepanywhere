const BUFFERED_HIGH_WATER_BYTES = 256 * 1024;
const BACKPRESSURE_RECHECK_MS = 8;
const CONTROL_DRAIN_TIMEOUT_MS = 750;

type Emit = () => void;

interface BulkFrame {
  requestId: string;
  emit: Emit;
  drained?: () => void;
}

type SocketState = {
  isOpen?(): boolean;
  bufferedAmount?(): number;
};

/** Owns queued frames and flush scheduling for one socket. */
export class RelayOutboundScheduler {
  private readonly control: Emit[] = [];
  private bulk: BulkFrame[] = [];
  private readonly controlWaiters = new Set<() => void>();
  private readonly lastChunk = new Map<string, BulkFrame>();
  private cancelFlush: (() => void) | null = null;
  private closed = false;

  constructor(
    private readonly socket: SocketState,
    private readonly onError: (error: unknown) => void,
  ) {}

  enqueueControl(emit: Emit): void {
    if (!this.isOpen()) return;
    this.control.push(emit);
    this.flushControl();
    if (this.control.length) this.scheduleFlush();
  }

  enqueueChunk(requestId: string, emit: Emit): boolean {
    if (!this.isOpen()) return false;
    const frame: BulkFrame = { requestId, emit };
    this.bulk.push(frame);
    this.lastChunk.set(requestId, frame);
    if (!this.cancelFlush) this.flush();
    return this.isOpen();
  }

  dropChunks(requestId: string): void {
    if (!this.lastChunk.has(requestId)) return;
    this.lastChunk.delete(requestId);
    this.bulk = this.bulk.filter((frame) => {
      if (frame.requestId !== requestId) return true;
      frame.drained?.();
      return false;
    });
  }

  waitForControl(timeoutMs = CONTROL_DRAIN_TIMEOUT_MS): Promise<void> {
    if (!this.control.length) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(deadline);
        this.controlWaiters.delete(finish);
        resolve();
      };
      const deadline = setTimeout(finish, timeoutMs);
      this.controlWaiters.add(finish);
    });
  }

  waitForChunks(requestId: string): Promise<void> | undefined {
    const tail = this.lastChunk.get(requestId);
    if (!tail) return undefined;
    return new Promise((resolve) => {
      tail.drained = resolve;
    });
  }

  close(): void {
    this.closed = true;
    this.cancelFlush?.();
    this.cancelFlush = null;
    this.control.length = 0;
    this.resolveControlWaiters();
    for (const frame of this.bulk) frame.drained?.();
    this.bulk.length = 0;
    this.lastChunk.clear();
  }

  private isOpen(): boolean {
    if (this.closed) return false;
    if (this.socket.isOpen?.() !== false) return true;
    this.close();
    return false;
  }

  private isBackpressured(): boolean {
    return (this.socket.bufferedAmount?.() ?? 0) >= BUFFERED_HIGH_WATER_BYTES;
  }

  private emit(frame: Emit): void {
    try {
      frame();
    } catch (error) {
      this.close();
      this.onError(error);
    }
  }

  private flushControl(): void {
    while (this.control.length && this.isOpen() && !this.isBackpressured()) {
      this.emit(this.control.shift()!);
    }
    if (!this.control.length) this.resolveControlWaiters();
  }

  private resolveControlWaiters(): void {
    for (const finish of this.controlWaiters) finish();
  }

  private flush(): void {
    this.flushControl();
    if (!this.isOpen()) return;
    if (this.isBackpressured()) {
      if (this.control.length || this.bulk.length) this.scheduleFlush();
      return;
    }
    const frame = this.bulk.shift();
    if (!frame) return;
    if (this.lastChunk.get(frame.requestId) === frame) {
      this.lastChunk.delete(frame.requestId);
    }
    this.emit(frame.emit);
    frame.drained?.();
    // Yield after every chunk, including the first of a burst whose producer
    // may enqueue its next piece from a promise continuation.
    if (this.isOpen()) this.scheduleFlush(true);
  }

  private scheduleFlush(yieldAfterChunk = false): void {
    if (this.cancelFlush) return;
    const run = () => {
      this.cancelFlush = null;
      this.flush();
    };
    if (yieldAfterChunk) {
      const handle = setImmediate(run);
      this.cancelFlush = () => clearImmediate(handle);
    } else {
      const handle = setTimeout(run, BACKPRESSURE_RECHECK_MS);
      this.cancelFlush = () => clearTimeout(handle);
    }
  }
}
