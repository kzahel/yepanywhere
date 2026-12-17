import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentAuthRouterPoolPolicy,
  AgentAuthRouterSessionSize,
  ThinkingOption,
} from "@yep-anywhere/shared";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";
import type { RouterConnection } from "./agent-auth-router-connection.js";
import { RouterUnavailable } from "./agent-auth-router-control.js";

export interface Allocation {
  thinking?: ThinkingOption;
  serviceTier?: string;
  poolId?: string;
  policy?: AgentAuthRouterPoolPolicy;
  requestedAccountId?: string;
  claudeAiConnectors?: boolean;
  /** The session consented to paid Codex credits at pool admission. */
  allowCredits?: true;
  /**
   * The capacity hint this fresh pool admission was prepared with. Kept so a
   * retried prepare repeats the same request identity; never inherited.
   */
  sessionSize?: AgentAuthRouterSessionSize;
  cancelled?: boolean;
  /**
   * The router refused this fresh allocation before it was committed, so no
   * provider ever ran on its token. A retried creation may replace it.
   */
  refusedBeforeCommit?: boolean;
  cancellationAcknowledged?: boolean;
  id: string;
  connectionId: string;
  accountId: string;
  provider: "claude" | "codex" | "antigravity";
  model: string;
  token: string;
}

interface PrivateState {
  connections: RouterConnection[];
  defaultRouterId?: string;
  allocations: Record<string, Allocation>;
}

interface SavedPrivateStateV1 {
  version: 1;
  connection?: RouterConnection;
  connections?: RouterConnection[];
  defaultRouterId?: string | null;
  allocations: Record<string, Allocation>;
}

function primaryConnection(state: PrivateState): RouterConnection | undefined {
  const primary = state.connections.find(
    (c) => c.routerId === state.defaultRouterId,
  );
  if (primary) return primary;
  const connected = state.connections.filter((c) => c.state === "connected");
  return connected.length === 1
    ? connected[0]
    : state.connections.find((c) => c.state !== "disconnected");
}

function checkPermissions(path: string, kind: "directory" | "store"): void {
  const stat = lstatSync(path);
  if (
    (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) ||
    (process.platform !== "win32" &&
      (stat.mode & 0o077 || stat.uid !== process.getuid?.()))
  )
    throw new Error(`Insecure router credential ${kind}`);
}

export class RouterStore {
  private state: PrivateState;
  private readonly file: string;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly operations = new Map<string, Promise<unknown>>();

  constructor(private readonly directory: string) {
    this.file = join(directory, "private.json");
    if (existsSync(directory)) checkPermissions(directory, "directory");
    if (!existsSync(this.file)) {
      this.state = { connections: [], allocations: {} };
      return;
    }
    checkPermissions(this.file, "store");
    const saved = JSON.parse(readFileSync(this.file, "utf8")) as
      | (PrivateState & { version: 2 })
      | SavedPrivateStateV1;
    if (
      !saved?.allocations ||
      typeof saved.allocations !== "object" ||
      Array.isArray(saved.allocations)
    )
      throw new Error("Invalid router credential store");
    if (saved.version === 1 && saved.connections === undefined) {
      const c = saved.connection;
      this.state = {
        connections: c && c.state !== "disconnected" ? [c] : [],
        defaultRouterId: c?.state === "connected" ? c.routerId : undefined,
        allocations: saved.allocations,
      };
    } else if (
      (saved.version === 1 || saved.version === 2) &&
      Array.isArray(saved.connections)
    ) {
      this.state = {
        connections: saved.connections,
        defaultRouterId: saved.defaultRouterId ?? undefined,
        allocations: saved.allocations,
      };
    } else {
      throw new Error("Invalid router credential store");
    }
  }

  get connections(): readonly RouterConnection[] {
    return this.state.connections;
  }

  get defaultRouterId(): string | null {
    return this.state.defaultRouterId ?? null;
  }

  get allocations(): Readonly<Record<string, Allocation>> {
    return this.state.allocations;
  }

  resolveConnection(target?: string): RouterConnection | undefined {
    if (target !== undefined)
      return (
        this.byId(target) ?? this.connections.find((c) => c.routerId === target)
      );
    return primaryConnection(this.state);
  }

  byId(id: string): RouterConnection | undefined {
    return this.connections.find((c) => c.id === id);
  }

  saveConnection(
    connection: RouterConnection,
    isDefault = false,
  ): Promise<void> {
    return this.save((state) => {
      if (isDefault && connection.state !== "connected")
        throw new RouterUnavailable(409, "Choose a connected default router.");
      const { connections } = state;
      const other = connections.find(
        (c) =>
          c.id !== connection.id &&
          (c.routerId === connection.routerId ||
            c.id === connection.routerId ||
            c.routerId === connection.id ||
            (c.kind === "hosted" && connection.kind === "hosted"
              ? c.origin === connection.origin
              : c.kind !== "hosted" &&
                connection.kind !== "hosted" &&
                c.socketPath === connection.socketPath)),
      );
      if (other)
        throw new RouterUnavailable(
          409,
          other.state === "revocation-pending"
            ? "Finish the pending router disconnect before pairing again."
            : "A connection already exists for this router or endpoint.",
        );
      const index = connections.findIndex((c) => c.id === connection.id);
      if (connection.state === "disconnected") {
        if (index !== -1) connections.splice(index, 1);
      } else if (index === -1) {
        connections.push(connection);
      } else {
        connections[index] = connection;
      }
      if (isDefault) state.defaultRouterId = connection.routerId;
      else if (
        !connections.some(
          (c) =>
            c.state === "connected" && c.routerId === state.defaultRouterId,
        )
      )
        state.defaultRouterId = connections.find(
          (c) => c.state === "connected",
        )?.routerId;
    });
  }

  saveAllocation(allocation: Allocation): Promise<void> {
    return this.save((state) => {
      state.allocations[allocation.id] = allocation;
    });
  }

  private save(update: (state: PrivateState) => void): Promise<void> {
    const result = this.writes.then(async () => {
      const next = {
        ...this.state,
        connections: [...this.connections],
        allocations: { ...this.allocations },
      };
      update(next);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      checkPermissions(this.directory, "directory");
      const saved: SavedPrivateStateV1 = {
        version: 1,
        ...next,
        defaultRouterId: next.defaultRouterId ?? null,
        // Older servers read only the primary pairing when rolled back.
        connection: primaryConnection(next),
      };
      await writeFileAtomically(this.file, JSON.stringify(saved), {
        mode: 0o600,
        durable: true,
      });
      this.state = next;
    });
    this.writes = result.catch(() => {});
    return result;
  }

  serializeConnection<T>(
    connectionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.serialize(`connection:${connectionId}`, operation);
  }

  serializeEndpoint<T>(
    endpoint: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.serialize(`endpoint:${endpoint}`, operation);
  }

  serializeSession<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.serialize(`session:${sessionId}`, operation);
  }

  private serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.operations.get(key) ?? Promise.resolve()).then(
      operation,
    );
    const tail = result.catch(() => {});
    this.operations.set(key, tail);
    void tail.then(() => {
      if (this.operations.get(key) === tail) this.operations.delete(key);
    });
    return result;
  }

  async drain(): Promise<void> {
    while (this.operations.size) {
      await Promise.all(this.operations.values());
    }
    await this.writes;
  }
}
