import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cliProcessLaunch } from "../../src/utils/cliProcessLaunch.js";

describe("Windows provider launch arguments", () => {
  const args = [
    "--settings",
    JSON.stringify({ env: { CUSTOM: 'a "quote" and %TEMP%!^<>&|' } }),
    "",
    "path with space\\",
  ];

  it.runIf(process.platform === "win32")(
    "round-trips settings JSON and cmd metacharacters through a native executable and a forwarding shim",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "ya (argv) & test-"));
      const shim = join(directory, "forward.cmd");
      const printArgv = "console.log(JSON.stringify(process.argv.slice(1)))";
      try {
        await writeFile(
          shim,
          `@"${process.execPath}" -e "${printArgv}" -- %*\r\n`,
        );
        for (const [command, argv] of [
          [process.execPath, ["-e", printArgv, "--", ...args]],
          [shim, args],
        ] as const) {
          const launch = cliProcessLaunch(command, [...argv], process.env);
          const result = spawnSync(launch.command, launch.args, {
            windowsVerbatimArguments: launch.windowsVerbatimArguments,
            windowsHide: true,
            encoding: "utf8",
            timeout: 5_000,
          });
          expect(result.error ?? result.stderr).toBe("");
          expect(result.status).toBe(0);
          expect(JSON.parse(result.stdout)).toEqual(args);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("allows multiline arguments only for a direct launch", () => {
    const multiline = ["first\nsecond"];
    expect(cliProcessLaunch("provider", multiline, {}, "win32").args).toEqual(
      multiline,
    );
    expect(() =>
      cliProcessLaunch("provider.cmd", multiline, {}, "win32"),
    ).toThrow("cannot receive multiline arguments");
  });
});
