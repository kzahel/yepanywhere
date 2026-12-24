import { describe, expect, it, vi } from "vitest";
import {
  type AdmissionTier,
  admissionHeadroom,
  ProviderMemoryBudget,
  ProviderMemoryCapacityError,
  readCgroupMemory,
} from "../src/sdk/providers/provider-memory-budget.mjs";

const MiB = 2 ** 20;
const ample = () => ({ total: 16_384 * MiB, available: 12_288 * MiB });
const empty = () => [];
// Fixture pids are real processes on the test host.
const residentOnly = async () => undefined;

describe("provider memory budget", () => {
  it("uses reclaimable cache at a namespaced cgroup root and stops there", () => {
    const files = new Map([
      ["/proc/self/cgroup", "0::/\n"],
      ["/sys/fs/cgroup/memory.max", String(1024 * MiB)],
      ["/sys/fs/cgroup/memory.high", "max"],
      ["/sys/fs/cgroup/memory.current", String(700 * MiB)],
      ["/sys/fs/cgroup/memory.stat", `inactive_file ${640 * MiB}\n`],
    ]);
    const reads: string[] = [];
    const result = readCgroupMemory((file) => {
      reads.push(file);
      return files.get(file) ?? "";
    });
    expect(result).toEqual({ total: 1024 * MiB, available: 964 * MiB });
    expect(reads).toEqual([...files.keys()]);
  });

  it("reserves competing starts before either can spawn and releases once", async () => {
    const budget = new ProviderMemoryBudget({ limit: "1024", readHost: ample });
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () => budget.reserve("claude", empty)),
    );
    const releases = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(releases).toHaveLength(2);
    expect(results[2]).toMatchObject({
      status: "rejected",
      reason: { outcome: "capacity_unavailable" },
    });
    releases[0]!();
    releases[0]!();
    await budget.reserve("codex", empty);
    await expect(budget.reserve("claude", empty)).rejects.toBeInstanceOf(
      ProviderMemoryCapacityError,
    );
  });

  it("charges observed descendants and retained process groups above the harness estimate", async () => {
    const budget = new ProviderMemoryBudget({
      limit: "1024",
      readHost: ample,
      readProportionalBytes: residentOnly,
      readProcesses: async () => [
        { pid: 10, parent: 1, group: 10, bytes: 200 * MiB },
        { pid: 11, parent: 10, group: 10, bytes: 200 * MiB },
        { pid: 12, parent: 1, group: 20, bytes: 300 * MiB },
      ],
    });
    await expect(
      budget.reserve("codex", () => [
        { provider: "claude", pid: 10, processGroupIds: [10] },
        { processGroupIds: [20] },
      ]),
    ).rejects.toThrow(/live estimate 812 MiB/);
  });

  it("excludes Windows orphans older than the process that reused their parent ID", async () => {
    const budget = new ProviderMemoryBudget({
      limit: "1024",
      readHost: ample,
      readProportionalBytes: residentOnly,
      readProcesses: async () => [
        { pid: 10, parent: 1, group: 0, started: 2, bytes: 300 * MiB },
        { pid: 11, parent: 10, group: 0, started: 1, bytes: 500 * MiB },
        { pid: 12, parent: 10, group: 0, started: 3, bytes: 250 * MiB },
      ],
    });
    const roots = () => [{ provider: "claude", pid: 10 }];
    const release = await budget.reserve("codex", roots);
    release();
    await expect(budget.reserve("claude", roots)).rejects.toThrow(
      /live estimate 550 MiB/,
    );
  });

  it("splits shared pages between processes and falls back to resident size per process", async () => {
    const reads: number[] = [];
    const budget = new ProviderMemoryBudget({
      limit: "1536",
      readHost: ample,
      readProcesses: async () => [
        { pid: 10, parent: 1, group: 10, bytes: 700 * MiB },
        { pid: 11, parent: 10, group: 10, bytes: 700 * MiB },
        { pid: 12, parent: 10, group: 10, bytes: 100 * MiB },
        { pid: 99, parent: 1, group: 99, bytes: 9000 * MiB },
      ],
      readProportionalBytes: async (pid) => {
        reads.push(pid);
        if (pid === 12) throw new Error("permission denied");
        return 400 * MiB;
      },
    });
    const roots = () => [{ provider: "claude", pid: 10 }];
    const release = await budget.reserve("claude", roots);
    await expect(budget.reserve("claude", roots)).rejects.toThrow(
      /live estimate 900 MiB/,
    );
    release();
    // One read per matched process and snapshot; unrelated ones are not read.
    expect(reads.sort((a, b) => a - b)).toEqual([10, 11, 12]);
  });

  it("charges a root that registers while memory is being sampled", async () => {
    const roots: { provider: string; pid: number }[] = [
      { provider: "claude", pid: 10 },
    ];
    const budget = new ProviderMemoryBudget({
      limit: "1024",
      readHost: ample,
      readProcesses: async () => [
        { pid: 10, parent: 1, group: 10, bytes: 100 * MiB },
      ],
      readProportionalBytes: async () => {
        roots.push({ provider: "claude", pid: 20 });
        return 100 * MiB;
      },
    });
    await expect(budget.reserve("claude", () => roots)).rejects.toThrow(
      /live estimate 1024 MiB/,
    );
  });

  describe("without an operator budget", () => {
    const GiB = 1024 * MiB;
    const admits = (
      admissionTier: AdmissionTier | undefined,
      available: number,
      total = 96 * GiB,
    ) =>
      new ProviderMemoryBudget({
        limit: "",
        readHost: () => ({ total, available }),
      })
        .reserve("claude", empty, { admissionTier })
        .then(
          () => true,
          (error: Error) => {
            expect(error).toBeInstanceOf(ProviderMemoryCapacityError);
            expect(error.message).toMatch(/system headroom/);
            return false;
          },
        );

    it("sheds helpers first, then automated launches, and people last", async () => {
      // 95% used: only the optional helper is shed.
      expect(await admits("interactive", 4.8 * GiB)).toBe(true);
      expect(await admits(undefined, 4.8 * GiB)).toBe(true);
      expect(await admits("automated", 4.8 * GiB)).toBe(true);
      expect(await admits("auxiliary", 4.8 * GiB)).toBe(false);
      expect(await admits("automated", 4.4 * GiB)).toBe(false);
      expect(await admits("interactive", 1.5 * GiB)).toBe(true);
      expect(await admits("interactive", 1.4 * GiB)).toBe(false);
    });

    it("scales the floors down on small hosts", () => {
      const tiers = ["interactive", "automated", "auxiliary"] as const;
      const floors = (total: number) =>
        tiers.map((tier) => Math.round(admissionHeadroom(total, tier) / MiB));
      expect(floors(96 * GiB)).toEqual([1024, 4096, 6144]);
      expect(floors(8 * GiB)).toEqual([512, 1024, 1365]);
    });

    it("ignores how much live providers use and never lists processes", async () => {
      const readProcesses = vi.fn(async () => [
        { pid: 10, parent: 1, group: 10, bytes: 80 * GiB },
      ]);
      const budget = new ProviderMemoryBudget({
        limit: "",
        readHost: () => ({ total: 96 * GiB, available: 9 * GiB }),
        readProcesses,
      });
      await budget.reserve("claude", () => [{ provider: "claude", pid: 10 }]);
      expect(readProcesses).not.toHaveBeenCalled();
    });

    it("counts competing starts against the headroom", async () => {
      const budget = new ProviderMemoryBudget({
        limit: "",
        readHost: () => ({ total: 96 * GiB, available: 2 * GiB }),
      });
      const release = await budget.reserve("claude", empty);
      await budget.reserve("claude", empty);
      await expect(budget.reserve("claude", empty)).rejects.toThrow(
        /system headroom/,
      );
      release(false);
      await budget.reserve("claude", empty);
    });

    it("keeps a started provider's estimate until readings can show its memory", async () => {
      let now = 0;
      const reads = [Promise.resolve(), Promise.resolve()];
      const slow = Promise.withResolvers<void>();
      const budget = new ProviderMemoryBudget({
        limit: "",
        // A reading that never changes, as if taken before the start.
        readHost: async () => {
          await reads.shift();
          return { total: 96 * GiB, available: 1.9 * GiB };
        },
        now: () => now,
      });
      const release = await budget.reserve("claude", empty);
      await expect(budget.reserve("claude", empty)).rejects.toThrow(
        /system headroom/,
      );
      // This request began before the release and answers long after it.
      reads.push(slow.promise);
      const earlier = budget.reserve("claude", empty);
      now = 10_000;
      release();
      now = 11_999;
      await expect(budget.reserve("claude", empty)).rejects.toThrow(
        /system headroom/,
      );
      now = 12_000;
      (await budget.reserve("claude", empty))(false);
      slow.resolve();
      await expect(earlier).rejects.toThrow(/system headroom/);
    });
  });

  it("charges a root whose reservation is still held only once", async () => {
    const root = { provider: "claude", pid: 10, startupReserved: true };
    const budget = new ProviderMemoryBudget({
      limit: "1024",
      readHost: ample,
      readProportionalBytes: residentOnly,
      readProcesses: async () => [
        { pid: 10, parent: 1, group: 10, bytes: 600 * MiB },
      ],
    });
    const release = await budget.reserve("claude", empty);
    // 512 reserved and 88 beyond it, so 384 more fits and 512 does not.
    (await budget.reserve("codex", () => [root]))(false);
    await expect(budget.reserve("claude", () => [root])).rejects.toThrow(
      /live estimate 88 MiB, reserved with request 1024 MiB/,
    );
    release();
    root.startupReserved = false;
    await expect(budget.reserve("claude", () => [root])).rejects.toThrow(
      /live estimate 600 MiB, reserved with request 512 MiB/,
    );
  });

  it("applies tier headroom under an operator budget, and neither at zero", async () => {
    const readHost = () => ({ total: 16_384 * MiB, available: 2048 * MiB });
    const budget = new ProviderMemoryBudget({ limit: "8192", readHost });
    await expect(
      budget.reserve("claude", empty, { admissionTier: "automated" }),
    ).rejects.toThrow(/system headroom/);
    await budget.reserve("claude", empty, { admissionTier: "interactive" });
    await new ProviderMemoryBudget({
      limit: "0",
      readHost: () => ({ total: 16_384 * MiB, available: 0 }),
    }).reserve("claude", empty, { admissionTier: "auxiliary" });
  });

  it("uses a conservative provider estimate when attribution is unavailable", async () => {
    const budget = new ProviderMemoryBudget({
      limit: "895",
      readHost: ample,
      readProcesses: async () => {
        throw new Error("process table unavailable");
      },
    });
    await expect(
      budget.reserve("codex", () => [{ provider: "claude", pid: 10 }]),
    ).rejects.toThrow(/live estimate 512 MiB/);
  });
});
