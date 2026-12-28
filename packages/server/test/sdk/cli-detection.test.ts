import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareCodexCliVersions,
  detectCodexCli,
  discoverCodexCliCandidates,
  findCodexCliPath,
  getCodexCommonPaths,
  getCodexCliVersion,
  isCodexCliAuthenticated,
  normalizeCodexCliVersion,
  parseCommandLookupOutput,
  probeCodexCliVersion,
  resetCodexCliDiscovery,
  selectCommandLookupTarget,
} from "../../src/sdk/cli-detection.js";
import {
  CODEX_INSTALLATION_FAMILY,
  ProviderInstallationCoordinator,
} from "../../src/services/ProviderInstallationCoordinator.js";

const launcherFixture = vi.hoisted(() => ({ path: "", target: "" }));

const hostCommonCodexPaths = new Set([
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
  "/opt/homebrew/bin/codex",
  "/usr/local/bin/codex",
]);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (target: Parameters<typeof actual.existsSync>[0]) =>
      typeof target === "string" && hostCommonCodexPaths.has(target)
        ? false
        : actual.existsSync(target),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const run = promisify(actual.execFile);
  const runShell = promisify(actual.exec);
  return {
    ...actual,
    exec: Object.assign(actual.exec.bind(undefined), {
      [promisify.custom]: (command: string, options: object) =>
        launcherFixture.path &&
        ["where codex", "which -a codex"].includes(command)
          ? Promise.resolve({ stdout: launcherFixture.path })
          : runShell(command, options),
    }),
    execFile: Object.assign(actual.execFile.bind(undefined), {
      [promisify.custom]: (file: string, args: string[], options: object) => {
        if (file === launcherFixture.path && args[0] === "--version")
          return Promise.resolve({
            stdout: readFileSync(launcherFixture.target, "utf8"),
          });
        if (
          launcherFixture.path &&
          args.includes("prefix") &&
          args.includes("-g")
        )
          return Promise.resolve({ stdout: "" });
        return run(file, args, options);
      },
    }),
  };
});

const tempDirs: string[] = [];
const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const systemPath =
  process.platform === "win32"
    ? [system32, join(system32, "WindowsPowerShell", "v1.0")].join(delimiter)
    : ["/usr/bin", "/bin"].join(delimiter);

beforeEach(() => {
  const absent = join(tmpdir(), "unconfigured-codex-locations");
  vi.stubEnv("PATH", systemPath);
  vi.stubEnv("USERPROFILE", absent);
  vi.stubEnv("HOME", absent);
  vi.stubEnv("LOCALAPPDATA", absent);
  vi.stubEnv("APPDATA", absent);
  vi.stubEnv("FNM_DIR", absent);
  vi.stubEnv("npm_config_cache", join(tmpdir(), "npm-cache"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  launcherFixture.path = launcherFixture.target = "";
  resetCodexCliDiscovery();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  // Windows CI's TEMP is an 8.3 short path; command lookup returns long ones.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createFakeCodex(
  dir: string,
  version: string,
  countProbes = false,
): string {
  if (process.platform === "win32") {
    const path = join(dir, "codex.cmd");
    const count = countProbes ? 'echo probe>>"%~dp0probes.txt"\r\n' : "";
    writeFileSync(
      path,
      `@echo off\r\n${count}echo codex-cli ${version}\r\n`,
      "utf-8",
    );
    return path;
  }

  const path = join(dir, "codex");
  const count = countProbes ? `echo probe >> "\${0%/*}/probes.txt"\n` : "";
  writeFileSync(
    path,
    `#!/bin/sh\n${count}echo codex-cli ${version}\n`,
    "utf-8",
  );
  chmodSync(path, 0o755);
  return path;
}

function prependPath(...dirs: string[]): void {
  process.env.PATH = [...dirs, systemPath].join(delimiter);
}

function createLauncherFixture(dir: string) {
  launcherFixture.path = join(
    dir,
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  launcherFixture.target = join(dir, "target-version.txt");
  writeFileSync(launcherFixture.path, "unchanged launcher");
  return (version: string) =>
    writeFileSync(launcherFixture.target, `codex-cli ${version}\n`);
}

function createCodexScript(
  dir: string,
  windows: string,
  posix: string,
): string {
  const path = join(dir, process.platform === "win32" ? "codex.cmd" : "codex");
  if (process.platform === "win32")
    writeFileSync(path, `@echo off\r\n${windows}\r\n`);
  else {
    writeFileSync(path, `#!/bin/sh\n${posix}\n`);
    chmodSync(path, 0o755);
  }
  return path;
}

describe("command lookup output", () => {
  it("parses ordered CRLF candidates and ignores blank lines", () => {
    expect(
      parseCommandLookupOutput("  C:\\npm\\pi  \r\nC:\\npm\\pi.cmd\r\n\r\n"),
    ).toEqual(["C:\\npm\\pi", "C:\\npm\\pi.cmd"]);
  });

  it("also accepts ordinary LF-delimited which output", () => {
    expect(
      parseCommandLookupOutput("/opt/homebrew/bin/pi\n/usr/local/bin/pi\n"),
    ).toEqual(["/opt/homebrew/bin/pi", "/usr/local/bin/pi"]);
  });

  it("selects a Windows command shim only for shell-owned launches", async () => {
    const output = "C:\\npm\\codex\r\nC:\\npm\\codex.cmd\r\n";
    const exists = () => true;

    expect(
      await selectCommandLookupTarget(output, "shell", "win32", exists),
    ).toBe("C:\\npm\\codex.cmd");
    expect(
      await selectCommandLookupTarget(output, "direct", "win32", exists),
    ).toBeNull();
  });

  it("selects a native Windows executable for shell-free launches", async () => {
    const output =
      "C:\\npm\\grok\r\nC:\\npm\\grok.cmd\r\nC:\\bin\\grok.exe\r\n";

    expect(
      await selectCommandLookupTarget(output, "direct", "win32", () => true),
    ).toBe("C:\\bin\\grok.exe");
  });

  it("keeps the first existing POSIX candidate for either launch mode", async () => {
    const output = "/stale/codex\n/usr/local/bin/codex\n";
    const exists = (path: string) => path.startsWith("/usr/local");

    expect(
      await selectCommandLookupTarget(output, "shell", "linux", exists),
    ).toBe("/usr/local/bin/codex");
  });
});

describe("Codex CLI detection", () => {
  it("includes current and legacy macOS desktop app executables", () => {
    expect(
      getCodexCommonPaths({
        platform: "darwin",
        homeDir: "/Users/test",
      }),
    ).toEqual(
      expect.arrayContaining([
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        "/Users/test/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex",
        "/Users/test/Applications/ChatGPT.app/Contents/Resources/codex",
        "/Applications/Codex.app/Contents/Resources/codex",
        "/Users/test/Applications/Codex.app/Contents/Resources/codex",
      ]),
    );
  });

  it("normalizes and compares Codex CLI semver output", () => {
    expect(normalizeCodexCliVersion("codex-cli 0.144.1")).toBe("0.144.1");
    expect(normalizeCodexCliVersion("v0.144.1-beta.1")).toBe("0.144.1-beta.1");
    expect(normalizeCodexCliVersion("no version")).toBeNull();

    expect(compareCodexCliVersions("0.144.1", "0.142.0")).toBeGreaterThan(0);
    expect(compareCodexCliVersions("0.144.1-beta.1", "0.144.1")).toBeLessThan(
      0,
    );
  });

  it("probes the version of a runnable codex candidate", async () => {
    const dir = makeTempDir("codex-version-");
    const codexPath = createFakeCodex(dir, "99.5.0");

    await expect(getCodexCliVersion(codexPath)).resolves.toBe(
      "codex-cli 99.5.0",
    );
  });

  it("keeps runtime and authentication probes separate", async () => {
    const dir = makeTempDir("codex-auth-");
    const authenticated = createFakeCodex(dir, "99.5.0");
    const loggedOut = join(
      dir,
      process.platform === "win32" ? "logged-out.cmd" : "logged-out",
    );
    writeFileSync(
      loggedOut,
      process.platform === "win32"
        ? "@echo off\r\nexit /b 1\r\n"
        : "#!/bin/sh\nexit 1\n",
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(loggedOut, 0o755);

    await expect(isCodexCliAuthenticated(authenticated)).resolves.toBe(true);
    await expect(isCodexCliAuthenticated(loggedOut)).resolves.toBe(false);
  });

  it("classifies empty and failed Codex version probes", async () => {
    const dir = makeTempDir("codex-probe-failure-");
    const emptyPath = join(
      dir,
      process.platform === "win32" ? "codex-empty.cmd" : "codex-empty",
    );
    writeFileSync(
      emptyPath,
      process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n",
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(emptyPath, 0o755);
    await expect(probeCodexCliVersion(emptyPath)).resolves.toMatchObject({
      ok: false,
      reason: "empty-output",
    });

    const missingPath = join(dir, "missing-codex");
    await expect(probeCodexCliVersion(missingPath)).resolves.toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("keeps an explicit codex path authoritative", async () => {
    const explicitDir = makeTempDir("codex-explicit-");
    const pathDir = makeTempDir("codex-path-");
    const explicitCodex = createFakeCodex(explicitDir, "1.0.0");
    createFakeCodex(pathDir, "99.9.0");
    prependPath(pathDir);

    await expect(findCodexCliPath(explicitCodex)).resolves.toBe(explicitCodex);
    await expect(detectCodexCli(explicitCodex)).resolves.toMatchObject({
      found: true,
      path: explicitCodex,
      version: "codex-cli 1.0.0",
    });
  });

  it("retries a bounded explicit-path replacement miss", async () => {
    const dir = makeTempDir("codex-replacement-retry-");
    const codexPath = join(
      dir,
      process.platform === "win32" ? "codex.cmd" : "codex",
    );
    const detection = findCodexCliPath(codexPath);

    await new Promise((resolve) => setTimeout(resolve, 25));
    createFakeCodex(dir, "7.8.9");

    await expect(detection).resolves.toBe(codexPath);
  });

  it("auto-detects the highest version rather than the first PATH hit", async () => {
    const oldDir = makeTempDir("codex-old-");
    const newDir = makeTempDir("codex-new-");
    createFakeCodex(oldDir, "99.1.0");
    const newerCodex = createFakeCodex(newDir, "99.2.0");
    prependPath(oldDir, newDir);

    await expect(findCodexCliPath()).resolves.toBe(newerCodex);
    await expect(detectCodexCli()).resolves.toMatchObject({
      found: true,
      path: newerCodex,
      version: "codex-cli 99.2.0",
    });
  });

  it("shares concurrent inventories and reuses unchanged probes across requests", async () => {
    const dir = makeTempDir("codex-discovery-");
    const path = createFakeCodex(dir, "99.5.0", true);
    prependPath(dir, dir);
    const getCandidate = async () =>
      (await discoverCodexCliCandidates()).find(
        (candidate) => candidate.path === path,
      );
    const probeCount = () =>
      readFileSync(join(dir, "probes.txt"), "utf8").trim().split(/\r?\n/)
        .length;
    const expected = { path, version: "codex-cli 99.5.0" };

    expect(await Promise.all([getCandidate(), getCandidate()])).toEqual([
      expected,
      expected,
    ]);
    expect(await getCandidate()).toEqual(expected);
    expect(probeCount()).toBe(1);

    // An external install replacing the launcher must be visible before expiry.
    createFakeCodex(dir, "99.60.0", true);
    expect(await getCandidate()).toEqual({
      path,
      version: "codex-cli 99.60.0",
    });
    expect(probeCount()).toBe(2);

    resetCodexCliDiscovery();
    expect(await getCandidate()).toEqual({
      path,
      version: "codex-cli 99.60.0",
    });
    expect(probeCount()).toBe(3);
  });

  it.skipIf(process.platform !== "win32")(
    "refreshes an unchanged native shim after its version cache expires",
    async () => {
      const dir = makeTempDir("codex-native-shim-");
      const setVersion = createLauncherFixture(dir);
      setVersion("99.1.0");
      const clock = vi.spyOn(Date, "now");
      try {
        const now = Date.now();
        clock.mockReturnValue(now);
        await expect(detectCodexCli()).resolves.toMatchObject({
          version: "codex-cli 99.1.0",
        });
        setVersion("99.2.0");
        clock.mockReturnValue(now + 299_999);
        await expect(detectCodexCli()).resolves.toMatchObject({
          version: "codex-cli 99.1.0",
        });
        clock.mockReturnValue(now + 300_000);
        await expect(detectCodexCli()).resolves.toMatchObject({
          version: "codex-cli 99.2.0",
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("refreshes an unchanged launcher inside an update and after another coordinator publishes", async () => {
    const dir = makeTempDir("codex-update-shim-");
    const setVersion = createLauncherFixture(dir);
    const options = {
      rootDir: join(dir, "leases"),
      ownerProbe: {
        aliveState: () => "alive" as const,
        startId: async () => "fixture-process",
      },
    };
    const coordinator = new ProviderInstallationCoordinator(options);
    const peer = new ProviderInstallationCoordinator(options);
    const check = (version: string) =>
      expect(detectCodexCli(undefined, coordinator)).resolves.toMatchObject({
        version: `codex-cli ${version}`,
      });
    setVersion("99.1.0");
    await check("99.1.0");
    await coordinator.runExclusiveUpdate(
      CODEX_INSTALLATION_FAMILY,
      async () => {
        await check("99.1.0");
        setVersion("99.2.0");
        await check("99.2.0");
      },
    );
    await check("99.2.0");
    await peer.runExclusiveUpdate(CODEX_INSTALLATION_FAMILY, async () => {
      setVersion("99.3.0");
    });
    await check("99.3.0");
  });

  it("retries a failed automatic version probe while its negative cache entry is fresh", async () => {
    const dir = makeTempDir("codex-discovery-retry-");
    const path = createCodexScript(
      dir,
      'if not exist "%~dp0attempted" (type nul > "%~dp0attempted" & exit /b 1)\r\necho codex-cli 99.5.0',
      `mark="\${0%/*}/attempted"\nif [ ! -f "$mark" ]; then touch "$mark"; exit 1; fi\necho codex-cli 99.5.0`,
    );
    prependPath(dir);

    await expect(detectCodexCli()).resolves.toMatchObject({
      found: true,
      path,
      version: "codex-cli 99.5.0",
    });
  });

  it.skipIf(process.platform !== "win32")(
    "ignores extensionless PATH shims and re-probes an unchanged npm shim after a package update",
    async () => {
      const dir = makeTempDir("codex-npm-discovery-");
      const shim = join(dir, "codex.cmd");
      const manifest = join(
        dir,
        "node_modules",
        "@openai",
        "codex",
        "package.json",
      );
      const version = join(dir, "version.txt");
      mkdirSync(join(manifest, ".."), { recursive: true });
      writeFileSync(join(dir, "codex"), "#!/bin/sh\n");
      writeFileSync(shim, '@echo off\r\ntype "%~dp0version.txt"\r\n');
      writeFileSync(manifest, '{"name":"@openai/codex","version":"99.1.0"}');
      writeFileSync(version, "codex-cli 99.1.0");
      prependPath(dir);

      const first = await discoverCodexCliCandidates();
      expect(first.find(({ path }) => path === shim)?.version).toBe(
        "codex-cli 99.1.0",
      );
      expect(
        first.find(({ path }) => path === join(dir, "codex")),
      ).toBeUndefined();

      writeFileSync(manifest, '{"name":"@openai/codex","version":"99.20.0"}');
      writeFileSync(version, "codex-cli 99.20.0");
      const updated = await discoverCodexCliCandidates();
      expect(updated.find(({ path }) => path === shim)?.version).toBe(
        "codex-cli 99.20.0",
      );
    },
  );

  it("keeps a desktop app's bundled prerelease from replacing a stable install", async () => {
    const stableDir = makeTempDir("codex-stable-");
    const appDir = join(
      makeTempDir("codex-app-"),
      "ChatGPT.app",
      "Contents",
      "Resources",
      "codex-cli",
      "bin",
    );
    mkdirSync(appDir, { recursive: true });
    const stableCodex = createFakeCodex(stableDir, "98.0.0");
    createFakeCodex(appDir, "99.0.0-alpha.1");
    prependPath(appDir, stableDir);

    await expect(findCodexCliPath()).resolves.toBe(stableCodex);
  });

  it("retries a failed primary probe instead of falling back to a desktop app prerelease", async () => {
    const stableDir = makeTempDir("codex-retry-stable-");
    const appDir = join(
      makeTempDir("codex-retry-app-"),
      "ChatGPT.app",
      "Contents",
      "Resources",
      "codex-cli",
      "bin",
    );
    mkdirSync(appDir, { recursive: true });
    const stableCodex = createCodexScript(
      stableDir,
      'if not exist "%~dp0attempted" (type nul > "%~dp0attempted" & exit /b 1)\r\necho codex-cli 98.5.0',
      `mark="\${0%/*}/attempted"\nif [ ! -f "$mark" ]; then touch "$mark"; exit 1; fi\necho codex-cli 98.5.0`,
    );
    createFakeCodex(appDir, "99.0.0-alpha.1");
    prependPath(appDir, stableDir);

    await expect(detectCodexCli()).resolves.toMatchObject({
      found: true,
      path: stableCodex,
      version: "codex-cli 98.5.0",
    });
  });
});
