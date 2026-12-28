import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  assertPrivateWindowsStorageAsync,
  resetVerifiedWindowsDirectories,
} from "../../../../scripts/provider-windows-process.mjs";

// Simulates the PowerShell probe on every platform. The Windows-only storage
// cases in provider-process-identity.test.mjs run the real one.
vi.mock("node:child_process", async (original) => ({
  ...(await original()),
  execFile: vi.fn(),
}));
vi.mock("node:fs", async (original) => {
  const actual = await original();
  const { win32 } = await import("node:path");
  const realpath = (path, done) => done(null, win32.resolve(path));
  return { ...actual, realpath };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

const user = "S-1-5-21-1-2-3-1001";
const access = (sid) =>
  JSON.stringify({
    user,
    entries: [
      {
        reparsePoint: false,
        owner: user,
        rules: [{ type: "AccessAllowed", sid }],
      },
    ],
  });
let directory;
let file;

/** Settles the next probe with execFile's own callback arguments. */
function answerProbe(...result) {
  vi.mocked(execFile).mockImplementationOnce((_path, _args, _options, done) => {
    queueMicrotask(() => done(...result));
    return { stdin: { on() {}, end() {} } };
  });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ya-storage-"));
  file = join(directory, "host.json");
  await writeFile(file, "{}");
  vi.mocked(execFile).mockReset();
  vi.mocked(lstat).mockClear();
});

afterEach(async () => {
  resetVerifiedWindowsDirectories();
  await rm(directory, { recursive: true, force: true });
});

it("checks nothing for a signal that is already aborted", async () => {
  const gone = AbortSignal.abort();
  await expect(
    assertPrivateWindowsStorageAsync(directory, [file], gone),
  ).rejects.toBe(gone.reason);
  expect(lstat).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
});

it("reports an abort during the metadata reads of a verified directory", async () => {
  answerProbe(null, access(user), "");
  await assertPrivateWindowsStorageAsync(directory, [file]);
  await assertPrivateWindowsStorageAsync(directory, [file]);
  expect(execFile).toHaveBeenCalledTimes(1);

  const { lstat: read } = await vi.importActual("node:fs/promises");
  const controller = new AbortController();
  vi.mocked(lstat).mockImplementation(async (path, options) => {
    if (path === file) controller.abort();
    return read(path, options);
  });
  try {
    await expect(
      assertPrivateWindowsStorageAsync(directory, [file], controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    vi.mocked(lstat).mockImplementation(read);
  }
});

it("trusts a directory only after a probe that finished and found it private", async () => {
  const check = (signal) =>
    assertPrivateWindowsStorageAsync(directory, [file], signal);
  answerProbe(Object.assign(new Error("exit 1"), { code: 1 }), "", "denied\n");
  await expect(check()).rejects.toThrow("denied");
  answerProbe(
    Object.assign(new Error("killed"), { killed: true, code: null }),
    "",
    "",
  );
  await expect(check()).rejects.toThrow("timed out after");
  answerProbe(null, access("S-1-1-0"), "");
  await expect(check()).rejects.toThrow("not private");

  // An abort can land after the probe has exited successfully.
  const controller = new AbortController();
  vi.mocked(execFile).mockImplementationOnce((_path, _args, _options, done) => {
    queueMicrotask(() => {
      done(null, access(user), "");
      controller.abort();
    });
    return { stdin: { on() {}, end() {} } };
  });
  await expect(check(controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });

  answerProbe(null, access(user), "");
  await check();
  expect(execFile).toHaveBeenCalledTimes(5);
});
