import { beforeEach, describe, expect, it, vi } from "vitest";

const fs = vi.hoisted(() => ({ readFile: vi.fn(), stat: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  ...fs,
}));

import { listenerStillRunning } from "../../src/utils/portListener.js";

/** `/proc/<pid>/stat` with a command name that contains the delimiters. */
const procStat = (start: string) =>
  `4242 (a) b) ${["S", "1", ...Array(17).fill("0"), start, "0"].join(" ")}\n`;

describe("listenerStillRunning", () => {
  const identity = { pid: 4242, start: "777" };

  beforeEach(() => {
    fs.readFile.mockReset().mockResolvedValue(procStat("777"));
    fs.stat.mockReset().mockResolvedValue({ uid: 1000 });
  });

  it("tells the identified process from a reused pid", async () => {
    await expect(listenerStillRunning(identity)).resolves.toBe(true);
    fs.readFile.mockResolvedValue(procStat("778"));
    await expect(listenerStillRunning(identity)).resolves.toBe(false);
  });

  it.each(["ENOENT", "ESRCH"])(
    "reads %s as a process that exited during the check",
    async (code) => {
      const gone = Object.assign(new Error(`${code}: gone, read`), { code });
      fs.readFile.mockRejectedValueOnce(gone);
      await expect(listenerStillRunning(identity)).resolves.toBe(false);
      fs.stat.mockRejectedValueOnce(gone);
      await expect(listenerStillRunning(identity)).resolves.toBe(false);
    },
  );

  it("reports any other read failure instead of assuming an exit", async () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    fs.readFile.mockRejectedValue(denied);
    await expect(listenerStillRunning(identity)).rejects.toBe(denied);
  });
});
