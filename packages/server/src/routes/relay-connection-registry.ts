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
    return () => {
      this.connections.delete(connectionId);
    };
  }

  /**
   * Close every socket except one that closes itself, such as the caller
   * whose response is still to be sent.
   */
  closeAll(exceptConnectionId?: string): void {
    for (const [connectionId, close] of [...this.connections]) {
      if (connectionId === exceptConnectionId) continue;
      this.connections.delete(connectionId);
      close();
    }
  }
}
