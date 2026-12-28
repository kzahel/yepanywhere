import { type ChildProcess, execFile } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOwnerOnlyIcaclsArgs,
  enforceOwnerOnlyPathPermissionsStrict,
} from "../../src/utils/filePermissions.js";
import {
  startPowerShell,
  verifyWindowsOwnerOnlyDescriptor,
  type WindowsSecurityDescriptor,
  WindowsOwnerOnlyAclWorker,
  workerScript,
} from "../../src/utils/windowsOwnerOnlyAcl.js";

const run = promisify(execFile);
const systemTool = (name: string) =>
  path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);

// Well-formed SIDs that no account on any host maps to.
const inheritedSid = "S-1-5-21-1111-2222-3333-1001";
const explicitSid = "S-1-5-21-1111-2222-3333-1002";

let testDir: string | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (testDir) await fs.rm(testDir, { recursive: true, force: true });
  testDir = null;
});

async function makeTestDir(): Promise<string> {
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), "permissions-test-"));
  return testDir;
}

/** Native oracle: the entries icacls prints for a path, such as "PC\me:(F)". */
async function readAcl(target: string): Promise<string[]> {
  const { stdout } = await run(systemTool("icacls.exe"), [target], {
    windowsHide: true,
  });
  expect(stdout.startsWith(target)).toBe(true);
  const entries = stdout.slice(target.length).split(/\r?\n\r?\n/)[0] ?? "";
  return entries.split(/\r?\n/).map((line) => line.trim());
}

async function expectOwnerOnly(
  target: string,
  kind: "file" | "directory",
): Promise<void> {
  const { stdout } = await run(systemTool("whoami.exe"), [], {
    windowsHide: true,
  });
  const rights = kind === "directory" ? "(oi)(ci)(f)" : "(f)";
  expect((await readAcl(target)).map((entry) => entry.toLowerCase())).toEqual([
    `${stdout.trim().toLowerCase()}:${rights}`,
  ]);
}

describe.skipIf(process.platform !== "win32")(
  "strict Windows owner-only permissions",
  () => {
    it("verifies files and directories when the PowerShell Security module cannot load", async () => {
      const root = await makeTestDir();
      const modules = path.join(root, "modules");
      const shadow = path.join(modules, "Microsoft.PowerShell.Security");
      await fs.mkdir(shadow, { recursive: true });
      await fs.writeFile(
        path.join(shadow, "Microsoft.PowerShell.Security.psd1"),
        "@{ ModuleVersion = '99.0'; RootModule = 'broken.psm1'; FunctionsToExport = @('Get-Acl'); CmdletsToExport = @() }",
      );
      await fs.writeFile(
        path.join(shadow, "broken.psm1"),
        "throw 'Security module unavailable for this process'; function Get-Acl {}",
      );
      vi.stubEnv(
        "PSModulePath",
        [modules, process.env.PSModulePath]
          .filter(Boolean)
          .join(path.delimiter),
      );
      // Establish the real failing boundary before exercising its replacement.
      await expect(
        run(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "Get-Acl ."],
          { windowsHide: true },
        ),
      ).rejects.toThrow();
      const directory = path.join(root, "private");
      const file = path.join(directory, "control é.json");
      await fs.mkdir(directory);
      await fs.writeFile(file, "{}");
      // A worker started by an earlier test would not see this environment.
      vi.resetModules();
      const { enforceOwnerOnlyPathPermissionsStrict: enforce } = await import(
        "../../src/utils/filePermissions.js"
      );
      await enforce(directory, "directory");
      await enforce(file, "file");
      await expectOwnerOnly(directory, "directory");
      const ascii = path.join(directory, "control.json");
      await fs.rename(file, ascii);
      await expectOwnerOnly(ascii, "file");
      expect(await fs.readFile(ascii, "utf8")).toBe("{}");
      // Failed Windows smoke 38301056103 spent 7s reaching one owner query;
      // allow ~4x that observation for cold PowerShell and the native oracle.
    }, 30_000);

    it("removes inherited and explicit entries for other principals", async () => {
      const parent = path.join(await makeTestDir(), "parent");
      const directory = path.join(parent, "private");
      const file = path.join(parent, "control.json");
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(file, "{}");
      // icacls cannot create entries for unmapped SIDs, so seed them with .NET.
      // Allows precede denies: this list is also in non-canonical order.
      await run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$ErrorActionPreference = 'Stop'
function Add-Aces($type, $path, $aces) {
  $acl = $type::GetAccessControl($path)
  $sddl = $acl.GetSecurityDescriptorSddlForm('Access')
  $at = $sddl.IndexOf('(')
  $acl.SetSecurityDescriptorSddlForm($sddl.Insert($at, $aces), 'Access')
  $type::SetAccessControl($path, $acl)
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Add-Aces ([IO.Directory]) $env:YEP_TEST_PARENT '(A;OICI;FR;;;${inheritedSid})'
$explicit = '(A;;FR;;;${explicitSid})(A;;FR;;;BG)(D;;WP;;;${explicitSid})(D;;WP;;;BG)(D;;WP;;;' + $user + ')'
Add-Aces ([IO.Directory]) $env:YEP_TEST_DIRECTORY $explicit
Add-Aces ([IO.File]) $env:YEP_TEST_FILE $explicit`,
        ],
        {
          env: {
            ...process.env,
            YEP_TEST_PARENT: parent,
            YEP_TEST_DIRECTORY: directory,
            YEP_TEST_FILE: file,
          },
          windowsHide: true,
        },
      );
      for (const [target, kind] of [
        [directory, "directory"],
        [file, "file"],
      ] as const) {
        const before = await readAcl(target);
        for (const seeded of [
          `${inheritedSid}:(I)`,
          `${explicitSid}:(DENY)`,
          `${explicitSid}:(R)`,
          "\\Guests:(DENY)",
          "\\Guests:(R)",
        ]) {
          expect(before.some((entry) => entry.includes(seeded))).toBe(true);
        }
        // Two named denies: Guests above and the current user.
        expect(before.filter((e) => e.includes("(DENY)"))).toHaveLength(3);

        await enforceOwnerOnlyPathPermissionsStrict(target, kind);

        await expectOwnerOnly(target, kind);
      }
      // Same cold PowerShell and budget as the native case above.
    }, 30_000);

    it("keeps children private while their parent is enforced", async () => {
      const root = await makeTestDir();
      // Entries a parent edit would propagate to an unprotected child.
      await run(
        systemTool("icacls.exe"),
        [root, "/grant", "*S-1-5-32-546:(OI)(CI)R"],
        { windowsHide: true },
      );
      const targets: [string, "file" | "directory"][] = [];
      for (let index = 0; index < 20; index += 1) {
        const parent = path.join(root, `parent-${index}`);
        const child = path.join(parent, "child");
        const file = path.join(child, "control.json");
        await fs.mkdir(child, { recursive: true });
        await fs.writeFile(file, "{}");
        targets.push([file, "file"], [parent, "directory"]);
        targets.push([child, "directory"]);
      }
      await Promise.all(
        targets.map(([target, kind]) =>
          enforceOwnerOnlyPathPermissionsStrict(target, kind),
        ),
      );
      await Promise.all(
        targets.map(([target, kind]) => expectOwnerOnly(target, kind)),
      );
    }, 30_000);

    it("rejects links and paths of the wrong kind without editing them", async () => {
      const root = await makeTestDir();
      const target = path.join(root, "target");
      const junction = path.join(root, "junction");
      const file = path.join(root, "file");
      await fs.mkdir(target);
      await fs.writeFile(file, "x");
      // Unlike a symbolic link, a junction needs no privilege.
      await fs.symlink(target, junction, "junction");
      const before = await Promise.all([target, file].map(readAcl));

      await expect(
        enforceOwnerOnlyPathPermissionsStrict(junction, "directory"),
      ).rejects.toThrow(/symbolic link/);
      await expect(
        enforceOwnerOnlyPathPermissionsStrict(file, "directory"),
      ).rejects.toThrow(/not a directory/);
      // The worker repeats both checks beside the edit.
      const worker = new WindowsOwnerOnlyAclWorker();
      await expect(worker.enforce(junction, "directory")).rejects.toThrow(
        /reparse point/,
      );
      await expect(worker.enforce(file, "directory")).rejects.toThrow(
        /wrong kind/,
      );
      expect(await Promise.all([target, file].map(readAcl))).toEqual(before);
    }, 30_000);

    it("replaces a lost worker and stops an idle one", async () => {
      const file = path.join(await makeTestDir(), "control.json");
      await fs.writeFile(file, "{}");
      const children: ChildProcess[] = [];
      const start = (script?: string) => {
        const child = startPowerShell(script);
        children.push(child);
        return child;
      };
      const worker = new WindowsOwnerOnlyAclWorker(() => start());
      const enforce = async () =>
        verifyWindowsOwnerOnlyDescriptor(
          await worker.enforce(file, "file"),
          "file",
        );
      expect(await enforce()).toEqual({ valid: true });
      expect(await enforce()).toEqual({ valid: true });
      expect(children).toHaveLength(1);
      // The next request reaches the dead worker before its exit is reported.
      children[0]!.kill();
      expect(await enforce()).toEqual({ valid: true });
      expect(children).toHaveLength(2);
      children[1]!.kill();

      const idle = new WindowsOwnerOnlyAclWorker(() => start(workerScript(50)));
      await idle.enforce(file, "file");
      const [code] = await once(children[2]!, "exit");
      expect(code).toBe(0);
      await idle.enforce(file, "file");
      expect(children).toHaveLength(4);
      await once(children[3]!, "exit");
    }, 30_000);

    it("fails after one retry when the worker cannot run", async () => {
      let starts = 0;
      const worker = new WindowsOwnerOnlyAclWorker(() => {
        starts += 1;
        return startPowerShell("throw 'blocked by policy'");
      });
      await expect(worker.enforce("C:\\missing", "file")).rejects.toThrow(
        /Windows ACL worker exited/,
      );
      expect(starts).toBe(2);
    }, 30_000);

    it("lets its process exit while the worker is idle", async () => {
      const file = path.join(await makeTestDir(), "control.json");
      await fs.writeFile(file, "{}");
      const module = new URL(
        "../../src/utils/filePermissions.ts",
        import.meta.url,
      ).href;
      const { stdout } = await run(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          "--input-type=module",
          "--eval",
          `const { enforceOwnerOnlyPathPermissionsStrict } = await import(process.argv[1]);
await enforceOwnerOnlyPathPermissionsStrict(process.argv[2], "file");
console.log("enforced");`,
          module,
          file,
        ],
        // Shorter than the worker's idle timeout.
        {
          cwd: fileURLToPath(new URL("../..", import.meta.url)),
          timeout: 20_000,
        },
      );
      expect(stdout.trim()).toBe("enforced");
    }, 30_000);
  },
);

describe("buildOwnerOnlyIcaclsArgs", () => {
  it("builds a non-inherited owner-only ACL command", () => {
    expect(
      buildOwnerOnlyIcaclsArgs("C:\\Users\\dev\\.yep\\auth.json", "dev"),
    ).toEqual([
      "C:\\Users\\dev\\.yep\\auth.json",
      "/inheritance:r",
      "/remove:d",
      "dev",
      "/grant:r",
      "dev:F",
      "/remove:g",
      "*S-1-1-0",
      "*S-1-5-11",
      "*S-1-5-32-545",
      "*S-1-5-32-546",
    ]);
  });
});

describe("Windows owner-only descriptor verification", () => {
  const user = "S-1-5-21-1000-1000-1000-1001";
  const grant = {
    type: "AccessAllowed",
    sid: user,
    mask: 0x1f01ff,
    flags: "None",
  };
  const valid: WindowsSecurityDescriptor = {
    user,
    owner: user,
    protected: true,
    entries: [grant],
  };

  it("accepts one explicit full-control owner entry", () => {
    expect(verifyWindowsOwnerOnlyDescriptor(valid, "file")).toEqual({
      valid: true,
    });
    const flags = "ObjectInherit, ContainerInherit";
    expect(
      verifyWindowsOwnerOnlyDescriptor(
        { ...valid, entries: [{ ...grant, flags }] },
        "directory",
      ),
    ).toEqual({ valid: true });
  });

  it.each<[string, Partial<WindowsSecurityDescriptor>, RegExp]>([
    ["another owner", { owner: explicitSid }, /not the current Windows/],
    ["no identity", { user: "", owner: "" }, /not the current Windows/],
    ["a missing DACL", { entries: null }, /no DACL/],
    ["an unprotected DACL", { protected: false }, /inherits/],
    ["an empty DACL", { entries: [] }, /0 owner entries/],
    [
      "another principal",
      { entries: [grant, { ...grant, sid: explicitSid }] },
      new RegExp(explicitSid),
    ],
    [
      "an owner deny beside the grant",
      { entries: [{ ...grant, type: "AccessDenied" }, grant] },
      /2 owner entries/,
    ],
    [
      "a lone owner deny",
      { entries: [{ ...grant, type: "AccessDenied" }] },
      /AccessDenied/,
    ],
    [
      "partial owner rights",
      { entries: [{ ...grant, mask: 0x120089 }] },
      /full control/,
    ],
    [
      "an inherited entry",
      { entries: [{ ...grant, flags: "Inherited" }] },
      /unexpected flags/,
    ],
  ])("rejects %s", (_name, change, reason) => {
    expect(
      verifyWindowsOwnerOnlyDescriptor({ ...valid, ...change }, "file"),
    ).toEqual({ valid: false, reason: expect.stringMatching(reason) });
  });

  it("requires a directory entry that children inherit", () => {
    expect(verifyWindowsOwnerOnlyDescriptor(valid, "directory")).toMatchObject({
      valid: false,
      reason: expect.stringContaining("unexpected flags"),
    });
  });
});

describe.skipIf(process.platform === "win32")(
  "strict POSIX owner-only permissions",
  () => {
    it("repairs and verifies regular files and directories", async () => {
      testDir = await fs.mkdtemp(path.join(os.tmpdir(), "permissions-test-"));
      const directory = path.join(testDir, "private");
      const file = path.join(directory, "control.json");
      await fs.mkdir(directory, { mode: 0o777 });
      await fs.writeFile(file, "{}", { mode: 0o666 });
      await fs.chmod(directory, 0o777);
      await fs.chmod(file, 0o666);

      await enforceOwnerOnlyPathPermissionsStrict(directory, "directory");
      await enforceOwnerOnlyPathPermissionsStrict(file, "file");

      expect((await fs.lstat(directory)).mode & 0o777).toBe(0o700);
      expect((await fs.lstat(file)).mode & 0o777).toBe(0o600);
      if (typeof process.getuid === "function") {
        expect((await fs.lstat(file)).uid).toBe(process.getuid());
      }
    });

    it("rejects symlinks and paths of the wrong kind", async () => {
      testDir = await fs.mkdtemp(path.join(os.tmpdir(), "permissions-test-"));
      const file = path.join(testDir, "file");
      const link = path.join(testDir, "link");
      await fs.writeFile(file, "x");
      await fs.symlink(file, link);

      await expect(
        enforceOwnerOnlyPathPermissionsStrict(link, "file"),
      ).rejects.toThrow(/symbolic link/);
      await expect(
        enforceOwnerOnlyPathPermissionsStrict(file, "directory"),
      ).rejects.toThrow(/not a directory/);
    });
  },
);
