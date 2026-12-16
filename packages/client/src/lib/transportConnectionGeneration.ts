/**
 * A transport's connection generation: it advances synchronously each time
 * the transport stops being ready, so a disconnect and reconnect that both
 * happen before React renders still read as a new connection. Capabilities
 * read from `/version` belong to one generation.
 */
import type { SourceTransport } from "./transport";

interface Tracker {
  generation: number;
  ready: boolean;
  listeners: Set<() => void>;
}

const trackers = new WeakMap<SourceTransport, Tracker>();

function tracker(transport: SourceTransport): Tracker {
  let current = trackers.get(transport);
  if (!current) {
    const created: Tracker = {
      generation: 0,
      ready: transport.status.getSnapshot().state === "ready",
      listeners: new Set(),
    };
    // Observed from first use for the transport's whole life, so a bounce
    // between a render and a subscriber's effect is not missed. The listener
    // holds only this tracker; the transport's own lifetime bounds it.
    transport.status.subscribe(() => {
      const ready = transport.status.getSnapshot().state === "ready";
      if (created.ready && !ready) {
        created.generation++;
        for (const listener of [...created.listeners]) listener();
      }
      created.ready = ready;
    });
    trackers.set(transport, created);
    current = created;
  }
  return current;
}

export function transportConnectionGeneration(
  transport: SourceTransport,
): number {
  return tracker(transport).generation;
}

export function subscribeTransportConnectionGeneration(
  transport: SourceTransport,
  listener: () => void,
): () => void {
  const { listeners } = tracker(transport);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
