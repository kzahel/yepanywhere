interface MemoryRoot {
  provider?: string;
  pid?: number;
  processGroupIds?: Iterable<number>;
  /** Its reservation is still held, so only growth past it is charged. */
  startupReserved?: boolean;
}

interface ProcessMemory {
  pid: number;
  parent: number;
  group: number;
  started?: number;
  bytes: number;
}

interface HostMemory {
  total: number;
  available: number;
}

/**
 * Who is waiting for a launch, which decides how much system memory it must
 * leave available: a person, an agent or schedule, or an optional helper.
 */
export type AdmissionTier = "interactive" | "automated" | "auxiliary";

export class ProviderMemoryCapacityError extends Error {
  readonly outcome: "capacity_unavailable";
  constructor(message?: string);
}

export function providerHostRequestError(
  response: { error?: string; outcome?: string },
  op: string,
): Error;

export function readCgroupMemory(read?: (file: string) => string): HostMemory;

/** Bytes that must stay available after a launch of this tier. */
export function admissionHeadroom(
  total: number,
  admissionTier?: AdmissionTier,
): number;

export class ProviderMemoryBudget {
  constructor(options?: {
    limit?: string;
    readHost?: () => HostMemory | Promise<HostMemory>;
    readProcesses?: () => Promise<ProcessMemory[]>;
    /** Shared-page-aware size of one process; undefined falls back to RSS. */
    readProportionalBytes?: (pid: number) => Promise<number | undefined>;
    /** Monotonic milliseconds. */
    now?: () => number;
  });
  /**
   * Resolves to an idempotent release. Hold it until the provider starts, then
   * the estimate still counts briefly against headroom that was read earlier.
   * Pass `false` when nothing started, which frees it at once.
   */
  reserve(
    provider: string,
    readRoots: () => MemoryRoot[],
    options?: { admissionTier?: AdmissionTier },
  ): Promise<(started?: boolean) => void>;
}
