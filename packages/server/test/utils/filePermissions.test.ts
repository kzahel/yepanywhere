import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOwnerOnlyIcaclsArgs,
  buildWindowsSetOwnerIcaclsArgs,
  enforceOwnerOnlyPathPermissionsStrict,
  parseWindowsCurrentIdentityOutput,
  parseWindowsIcaclsOutput,
  planWindowsAclRemovals,
  verifyWindowsObjectOwner,
  verifyWindowsOwnerOnlyAcl,
} from "../../src/utils/filePermissions.js";

// Well-formed SIDs that no account on any host maps to.
const inheritedSid = "S-1-5-21-1111-2222-3333-1001";
const explicitSid = "S-1-5-21-1111-2222-3333-1002";

let testDir: string | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (testDir) await fs.rm(testDir, { recursive: true, force: true });
  testDir = null;
});

describe.skipIf(process.platform !== "win32")(
  "strict Windows owner-only permissions",
  () => {
    it("verifies files and directories when the PowerShell Security module cannot load", async () => {
      testDir = await fs.mkdtemp(path.join(os.tmpdir(), "permissions-test-"));
      const modules = path.join(testDir, "modules");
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
      const run = promisify(execFile);
      // Establish the real failing boundary before exercising its replacement.
      await expect(
        run(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "Get-Acl ."],
          { windowsHide: true },
        ),
      ).rejects.toThrow();
      const { stdout: identity } = await run(
        "whoami",
        ["/user", "/fo", "csv", "/nh"],
        { windowsHide: true },
      );
      const owner = /"([^"]+)","(S-[\d-]+)"/i.exec(identity);
      expect(owner).not.toBeNull();
      const directory = path.join(testDir, "private");
      const file = path.join(directory, "control.json");
      await fs.mkdir(directory);
      await fs.writeFile(file, "{}");
      for (const [target, kind] of [
        [directory, "directory"],
        [file, "file"],
      ] as const) {
        await enforceOwnerOnlyPathPermissionsStrict(target, kind);
        const { stdout: acl } = await run("icacls", [target], {
          windowsHide: true,
        });
        expect(verifyWindowsOwnerOnlyAcl(acl, target, owner![1]!)).toEqual({
          valid: true,
        });
      }
      expect(await fs.readFile(file, "utf8")).toBe("{}");
      // Failed Windows smoke 38301056103 spent 7s reaching one owner query;
      // allow ~4x that observation for both path kinds and the native oracle.
    }, 30_000);

    it("removes inherited and explicit entries for unresolved SIDs", async () => {
      testDir = await fs.mkdtemp(path.join(os.tmpdir(), "permissions-test-"));
      const run = promisify(execFile);
      const parent = path.join(testDir, "parent");
      const directory = path.join(parent, "private");
      const file = path.join(parent, "control.json");
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(file, "{}");
      // icacls cannot create entries for unmapped SIDs, so seed them with .NET.
      const { stdout: identity } = await run(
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
Add-Aces ([IO.Directory]) $env:YEP_TEST_PARENT '(A;OICI;FR;;;${inheritedSid})'
$explicit = '(D;;WP;;;${explicitSid})(D;;WP;;;BG)(A;;FR;;;${explicitSid})(A;;FR;;;BG)'
Add-Aces ([IO.Directory]) $env:YEP_TEST_DIRECTORY $explicit
Add-Aces ([IO.File]) $env:YEP_TEST_FILE $explicit
[Security.Principal.WindowsIdentity]::GetCurrent().Name`,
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
        const { stdout: before } = await run("icacls", [target], {
          windowsHide: true,
        });
        const entries = parseWindowsIcaclsOutput(before, target);
        expect(entries).toContainEqual(
          expect.objectContaining({
            principal: inheritedSid,
            permissions: expect.arrayContaining(["I"]),
          }),
        );
        for (const access of ["allow", "deny"]) {
          expect(entries).toContainEqual(
            expect.objectContaining({ principal: explicitSid, access }),
          );
        }

        await enforceOwnerOnlyPathPermissionsStrict(target, kind);

        const { stdout: after } = await run("icacls", [target], {
          windowsHide: true,
        });
        expect(
          verifyWindowsOwnerOnlyAcl(after, target, identity.trim()),
        ).toEqual({ valid: true });
      }
      // Same process mix and budget as the native case above.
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

  it("builds a separate object-owner command", () => {
    expect(
      buildWindowsSetOwnerIcaclsArgs(
        "C:\\Users\\dev\\.yep\\auth.json",
        "WORKSTATION\\dev",
      ),
    ).toEqual([
      "C:\\Users\\dev\\.yep\\auth.json",
      "/setowner",
      "WORKSTATION\\dev",
    ]);
  });

  it("removes owner denies before granting a directory ACL", () => {
    expect(
      buildOwnerOnlyIcaclsArgs(
        "C:\\Users\\dev\\.yep\\public-shares",
        "WORKSTATION\\dev",
        "directory",
        ["BUILTIN\\Users"],
      ),
    ).toEqual([
      "C:\\Users\\dev\\.yep\\public-shares",
      "/inheritance:r",
      "/remove:d",
      "WORKSTATION\\dev",
      "/grant:r",
      "WORKSTATION\\dev:(OI)(CI)F",
      "/remove:g",
      "BUILTIN\\Users",
    ]);
  });

  it("prefixes raw SIDs once and removes denies separately", () => {
    expect(
      buildOwnerOnlyIcaclsArgs(
        "C:\\private",
        "S-1-5-21-1-2-3-500",
        "file",
        [explicitSid, `*${explicitSid}`, "WORKSTATION\\S-1-team"],
        ["BUILTIN\\Guests", explicitSid],
      ),
    ).toEqual([
      "C:\\private",
      "/inheritance:r",
      "/remove:d",
      "*S-1-5-21-1-2-3-500",
      "BUILTIN\\Guests",
      `*${explicitSid}`,
      "/grant:r",
      "*S-1-5-21-1-2-3-500:F",
      "/remove:g",
      `*${explicitSid}`,
      "WORKSTATION\\S-1-team",
    ]);
    expect(buildWindowsSetOwnerIcaclsArgs("C:\\private", explicitSid)).toEqual([
      "C:\\private",
      "/setowner",
      `*${explicitSid}`,
    ]);
  });
});

describe("planWindowsAclRemovals", () => {
  it("separates unresolved SIDs and omits inherited and owner entries", () => {
    const filePath = "C:\\private";
    const output = [
      `${filePath} ${explicitSid}:(DENY)(W)`,
      "  BUILTIN\\Guests:(DENY)(W)",
      `  ${explicitSid}:(R)`,
      "  BUILTIN\\Guests:(R)",
      "  WORKSTATION\\DEV:(F)",
      `  ${inheritedSid}:(I)(OI)(CI)(M,DC)`,
      "  BUILTIN\\Users:(I)(RX)",
    ].join("\r\n");
    expect(
      planWindowsAclRemovals(
        parseWindowsIcaclsOutput(output, filePath),
        "WORKSTATION\\dev",
      ),
    ).toEqual({
      grantPrincipals: ["BUILTIN\\Guests"],
      denyPrincipals: ["BUILTIN\\Guests"],
      unresolvedSids: [explicitSid],
    });
  });
});

describe("Windows owner-only ACL verification", () => {
  const filePath = "C:\\Users\\dev\\.yep\\auth.json";
  const owner = "WORKSTATION\\dev";

  it("parses icacls entries independently of the queried path", () => {
    expect(
      parseWindowsIcaclsOutput(
        `${filePath} ${owner}:(F)\r\n  BUILTIN\\Users:(I)(RX)\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
        filePath,
      ),
    ).toEqual([
      { principal: owner, access: "allow", permissions: ["F"] },
      {
        principal: "BUILTIN\\Users",
        access: "allow",
        permissions: ["I", "RX"],
      },
    ]);
  });

  it("accepts one explicit full-control owner grant", () => {
    expect(
      verifyWindowsOwnerOnlyAcl(
        `${filePath} ${owner}:(F)\r\n`,
        filePath,
        owner,
      ),
    ).toEqual({ valid: true });
  });

  it("parses and rejects an owner DENY entry beside an allow grant", () => {
    const output = `${filePath} ${owner}:(DENY)(W)\r\n  ${owner}:(F)\r\n`;
    expect(parseWindowsIcaclsOutput(output, filePath)).toEqual([
      { principal: owner, access: "deny", permissions: ["W"] },
      { principal: owner, access: "allow", permissions: ["F"] },
    ]);
    expect(verifyWindowsOwnerOnlyAcl(output, filePath, owner)).toMatchObject({
      valid: false,
      reason: expect.stringContaining("DENY"),
    });
  });

  it("rejects inherited, shared, incomplete, and unparseable ACLs", () => {
    expect(
      verifyWindowsOwnerOnlyAcl(
        `${filePath} ${owner}:(I)(F)\r\n`,
        filePath,
        owner,
      ),
    ).toMatchObject({
      valid: false,
      reason: expect.stringContaining("inherited"),
    });
    expect(
      verifyWindowsOwnerOnlyAcl(
        `${filePath} ${owner}:(F)\r\n  BUILTIN\\Users:(RX)\r\n`,
        filePath,
        owner,
      ),
    ).toMatchObject({
      valid: false,
      reason: expect.stringContaining("BUILTIN"),
    });
    expect(
      verifyWindowsOwnerOnlyAcl(
        `${filePath} ${owner}:(R)\r\n`,
        filePath,
        owner,
      ),
    ).toMatchObject({
      valid: false,
      reason: expect.stringContaining("full control"),
    });
    expect(
      verifyWindowsOwnerOnlyAcl(
        `${filePath} ${owner}:(F)\r\n  ${explicitSid}:(R)\r\n`,
        filePath,
        owner,
      ),
    ).toMatchObject({
      valid: false,
      reason: expect.stringContaining(explicitSid),
    });
    expect(
      verifyWindowsOwnerOnlyAcl("nonsense", filePath, owner),
    ).toMatchObject({
      valid: false,
      reason: expect.stringContaining("no access entries"),
    });
  });
});

describe("Windows object-owner verification", () => {
  const currentSid = "S-1-5-21-1000-1000-1000-1001";

  it("parses the current Windows principal and SID", () => {
    expect(
      parseWindowsCurrentIdentityOutput(
        JSON.stringify({
          principal: "WORKSTATION\\dev",
          sid: currentSid,
        }),
      ),
    ).toEqual({
      principal: "WORKSTATION\\dev",
      sid: currentSid,
    });
    expect(() => parseWindowsCurrentIdentityOutput("not json")).toThrow(
      /parse current Windows identity/,
    );
    expect(() =>
      parseWindowsCurrentIdentityOutput(
        JSON.stringify({ principal: "WORKSTATION\\dev" }),
      ),
    ).toThrow(/identity is incomplete/);
  });

  it("requires the queried object-owner SID to match the process identity", () => {
    expect(
      verifyWindowsObjectOwner(currentSid, currentSid.toLowerCase()),
    ).toEqual({ valid: true });
    expect(
      verifyWindowsObjectOwner(currentSid, "S-1-5-21-2000-2000-2000-2002"),
    ).toMatchObject({
      valid: false,
      reason: expect.stringContaining("not the current Windows identity"),
    });
    expect(verifyWindowsObjectOwner(currentSid, "")).toMatchObject({
      valid: false,
      reason: expect.stringContaining("no SID"),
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
