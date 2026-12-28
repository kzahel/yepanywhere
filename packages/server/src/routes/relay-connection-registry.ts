/**
 * Live Remote Access sockets the relay handed over, app and speech alike.
 * The relay client forgets a socket once it is claimed, so leaving relay mode
 * needs this list to end them.
 */
export class RelayConnectionRegistry {
  private readonly connections = new Map<string, () => void>();

  /** Track a socket until the returned function is called. */
  track(connectionId: string, close: () => void): () => void {
    this.connections.set(connectionId, close);
    return () => this.release(connectionId);
  }

  /**
   * Leave a socket to whoever will close it, such as the request whose
   * response it still has to carry.
   */
  release(connectionId: string): void {
    this.connections.delete(connectionId);
  }

  closeAll(): void {
    for (const [connectionId, close] of [...this.connections]) {
      this.connections.delete(connectionId);
      close();
    }
  }
}
