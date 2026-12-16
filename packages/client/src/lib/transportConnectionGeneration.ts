/**
 * A transport's connection generation: it advances synchronously each time
 * the transport stops being ready, so a disconnect and reconnect that both
 * happen before React renders still read as a new connection. Capabilities
 * read from `/version` belong to one generation. Listeners hear both that
 * and the transport becoming ready again, when a deferred read can start.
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
      if (created.ready === ready) return;
      if (!ready) created.generation++;
      created.ready = ready;
      for (const listener of [...created.listeners]) listener();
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

export function transportIsReady(transport: SourceTransport): boolean {
  return tracker(transport).ready;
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
