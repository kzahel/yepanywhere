import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { userInfo } from "node:os";
import { promisify } from "node:util";

export const OWNER_READ_WRITE_FILE_MODE = 0o600;
const OWNER_READ_WRITE_DIRECTORY_MODE = 0o700;

export type OwnerOnlyPathKind = "file" | "directory";

export interface WindowsAclEntry {
  principal: string;
  access: "allow" | "deny";
  permissions: string[];
}

interface WindowsAclRemovalPlan {
  grantPrincipals: string[];
  denyPrincipals: string[];
  unresolvedSids: string[];
}

export interface WindowsAclVerification {
  valid: boolean;
  reason?: string;
}

export interface WindowsCurrentIdentity {
  principal: string;
  sid: string;
}

const execFileAsync = promisify(execFile);
const WINDOWS_OWNER_QUERY_PATH_ENV = "YEP_OWNER_ONLY_QUERY_PATH";
const WINDOWS_PURGE_SIDS_ENV = "YEP_OWNER_ONLY_PURGE_SIDS";
const WINDOWS_RAW_SID_PATTERN = /^\*?(S-\d+(?:-\d+)+)$/i;
const WINDOWS_CURRENT_IDENTITY_COMMAND =
  "$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent(); " +
  "[pscustomobject]@{ principal = $identity.Name; sid = $identity.User.Value } | ConvertTo-Json -Compress";
let windowsCurrentIdentityPromise: Promise<WindowsCurrentIdentity> | undefined;
let windowsAclEditTail: Promise<void> = Promise.resolve();

const WINDOWS_SHARED_PRINCIPALS_TO_REMOVE = [
  "*S-1-1-0", // Everyone
  "*S-1-5-11", // Authenticated Users
  "*S-1-5-32-545", // Builtin Users
  "*S-1-5-32-546", // Builtin Guests
];

/** `icacls` reads a SID without a leading `*` as an account name. */
function toIcaclsPrincipal(principal: string): string {
  const sid = WINDOWS_RAW_SID_PATTERN.exec(principal)?.[1];
  return sid ? `*${sid}` : principal;
}

/**
 * Build an `icacls` command that removes inherited shared access and grants
 * only the server user full control. Exported so non-Windows tests can verify
 * the Windows ACL shape without shelling out to platform-specific tooling.
 */
export function buildWindowsSetOwnerIcaclsArgs(
  targetPath: string,
  principal: string,
): string[] {
  return [targetPath, "/setowner", toIcaclsPrincipal(principal)];
}

export function buildOwnerOnlyIcaclsArgs(
  targetPath: string,
  username = userInfo().username,
  kind: OwnerOnlyPathKind = "file",
  otherPrincipals: readonly string[] = WINDOWS_SHARED_PRINCIPALS_TO_REMOVE,
  deniedPrincipals: readonly string[] = [],
): string[] {
  const owner = toIcaclsPrincipal(username);
  const grant = kind === "directory" ? `${owner}:(OI)(CI)F` : `${owner}:F`;
  return [
    targetPath,
    "/inheritance:r",
    "/remove:d",
    ...new Set([owner, ...deniedPrincipals.map(toIcaclsPrincipal)]),
    "/grant:r",
    grant,
    ...(otherPrincipals.length > 0
      ? ["/remove:g", ...new Set(otherPrincipals.map(toIcaclsPrincipal))]
      : []),
  ];
}

export function parseWindowsIcaclsOutput(
  output: string,
  filePath: string,
): WindowsAclEntry[] {
  const entries: WindowsAclEntry[] = [];
  for (const [index, rawLine] of output
    .replaceAll("\r", "")
    .split("\n")
    .entries()) {
    let line = rawLine.trim();
    if (index === 0 && line.startsWith(filePath)) {
      line = line.slice(filePath.length).trim();
    }
    if (!line || /^Successfully processed /i.test(line)) continue;
    const match = /^(.*?):((?:\([^)]*\))+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const permissions = [...match[2].matchAll(/\(([^)]*)\)/g)].map(
      (permission) => permission[1] ?? "",
    );
    const denied = permissions.includes("DENY");
    entries.push({
      principal: match[1].trim(),
      access: denied ? "deny" : "allow",
      permissions: permissions.filter((permission) => permission !== "DENY"),
    });
  }
  return entries;
}

/**
 * Select the explicit non-owner entries that must be removed individually.
 * Inherited entries are omitted because `/inheritance:r` drops them all.
 *
 * `icacls` prints a raw SID only when it cannot map it to an account, and then
 * exits 1332 for any edit naming that SID, even as `*S-...`. Those entries need
 * a removal path other than `icacls`.
 */
export function planWindowsAclRemovals(
  entries: readonly WindowsAclEntry[],
  owner: string,
): WindowsAclRemovalPlan {
  const normalizedOwner = owner.toLocaleLowerCase("en-US");
  const grantPrincipals = new Set<string>();
  const denyPrincipals = new Set<string>();
  const unresolvedSids = new Set<string>();
  for (const { principal, access, permissions } of entries) {
    if (
      permissions.includes("I") ||
      principal.toLocaleLowerCase("en-US") === normalizedOwner
    ) {
      continue;
    }
    const sid = WINDOWS_RAW_SID_PATTERN.exec(principal)?.[1];
    if (sid) unresolvedSids.add(sid);
    else if (access === "deny") denyPrincipals.add(principal);
    else grantPrincipals.add(principal);
  }
  return {
    grantPrincipals: [...grantPrincipals],
    denyPrincipals: [...denyPrincipals],
    unresolvedSids: [...unresolvedSids],
  };
}

export function verifyWindowsOwnerOnlyAcl(
  output: string,
  filePath: string,
  owner: string,
): WindowsAclVerification {
  const entries = parseWindowsIcaclsOutput(output, filePath);
  if (entries.length === 0) {
    return { valid: false, reason: "ACL query returned no access entries" };
  }
  const normalizedOwner = owner.toLocaleLowerCase("en-US");
  const ownerEntries = entries.filter(
    (entry) => entry.principal.toLocaleLowerCase("en-US") === normalizedOwner,
  );
  if (ownerEntries.length === 0) {
    return { valid: false, reason: "ACL does not grant the current owner" };
  }
  if (ownerEntries.some((entry) => entry.access === "deny")) {
    return { valid: false, reason: "ACL retains an owner DENY entry" };
  }
  const inherited = entries.find((entry) => entry.permissions.includes("I"));
  if (inherited) {
    return {
      valid: false,
      reason: `ACL retains inherited access for ${inherited.principal}`,
    };
  }
  const other = entries.find(
    (entry) => entry.principal.toLocaleLowerCase("en-US") !== normalizedOwner,
  );
  if (other) {
    return {
      valid: false,
      reason: `ACL grants access to ${other.principal}`,
    };
  }
  if (
    !ownerEntries.some(
      (entry) => entry.access === "allow" && entry.permissions.includes("F"),
    )
  ) {
    return { valid: false, reason: "ACL does not grant owner full control" };
  }
  return { valid: true };
}

export function parseWindowsCurrentIdentityOutput(
  output: string,
): WindowsCurrentIdentity {
  let value: unknown;
  try {
    value = JSON.parse(output.trim());
  } catch {
    throw new Error("Unable to parse current Windows identity");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Current Windows identity is incomplete");
  }
  const { principal, sid } = value as Record<string, unknown>;
  if (
    typeof principal !== "string" ||
    !principal ||
    typeof sid !== "string" ||
    !sid
  ) {
    throw new Error("Current Windows identity is incomplete");
  }
  return { principal, sid };
}

export function verifyWindowsObjectOwner(
  currentSid: string,
  ownerSid: string,
): WindowsAclVerification {
  if (!ownerSid) {
    return { valid: false, reason: "Object-owner query returned no SID" };
  }
  if (
    currentSid.toLocaleLowerCase("en-US") !==
    ownerSid.toLocaleLowerCase("en-US")
  ) {
    return {
      valid: false,
      reason: `Object owner ${ownerSid} is not the current Windows identity`,
    };
  }
  return { valid: true };
}

/**
 * Enforce owner read/write file permissions for local secret files.
 */
export async function enforceOwnerReadWriteFilePermissions(
  filePath: string,
  logPrefix: string,
): Promise<void> {
  if (process.platform === "win32") {
    await enforceWindowsOwnerOnlyFilePermissions(filePath, logPrefix);
    return;
  }

  try {
    await fs.chmod(filePath, OWNER_READ_WRITE_FILE_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    console.warn(
      `${logPrefix} Failed to enforce 0600 permissions on ${filePath}:`,
      error,
    );
  }
}

export async function enforceOwnerOnlyPathPermissionsStrict(
  targetPath: string,
  kind: OwnerOnlyPathKind,
): Promise<void> {
  if (process.platform === "win32") {
    await enforceWindowsOwnerOnlyPathPermissionsStrict(targetPath, kind);
    return;
  }

  const expectedMode =
    kind === "file"
      ? OWNER_READ_WRITE_FILE_MODE
      : OWNER_READ_WRITE_DIRECTORY_MODE;
  const before = await fs.lstat(targetPath);
  if (before.isSymbolicLink()) {
    throw new Error(
      `Owner-only ${kind} path is a symbolic link: ${targetPath}`,
    );
  }
  if (
    (kind === "file" && !before.isFile()) ||
    (kind === "directory" && !before.isDirectory())
  ) {
    throw new Error(`Owner-only path is not a ${kind}: ${targetPath}`);
  }
  await fs.chmod(targetPath, expectedMode);
  const after = await fs.lstat(targetPath);
  if ((after.mode & 0o777) !== expectedMode || (after.mode & 0o077) !== 0) {
    throw new Error(
      `Owner-only ${kind} permissions were not applied to ${targetPath}`,
    );
  }
  if (typeof process.getuid === "function" && after.uid !== process.getuid()) {
    throw new Error(`Owner-only ${kind} has the wrong owner: ${targetPath}`);
  }
}

async function getWindowsCurrentIdentity(): Promise<WindowsCurrentIdentity> {
  windowsCurrentIdentityPromise ??= execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      WINDOWS_CURRENT_IDENTITY_COMMAND,
    ],
    { windowsHide: true },
  ).then(({ stdout }) => parseWindowsCurrentIdentityOutput(stdout));
  return windowsCurrentIdentityPromise;
}

async function getWindowsObjectOwnerSid(
  targetPath: string,
  kind: OwnerOnlyPathKind,
): Promise<string> {
  // Get-Acl's module failed to load in the inherited desktop CI environment
  // (38301056103). Query the same descriptor through .NET Framework without
  // depending on PowerShell module discovery.
  const command =
    `$acl = [System.IO.${kind === "directory" ? "Directory" : "File"}]::GetAccessControl($env:${WINDOWS_OWNER_QUERY_PATH_ENV}); ` +
    "$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value";
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      env: { ...process.env, [WINDOWS_OWNER_QUERY_PATH_ENV]: targetPath },
      windowsHide: true,
    },
  );
  return stdout.trim();
}

/** Remove explicit allow and deny entries by SID, without account lookup. */
async function purgeWindowsAclSids(
  targetPath: string,
  kind: OwnerOnlyPathKind,
  sids: readonly string[],
): Promise<void> {
  const type = `[System.IO.${kind === "directory" ? "Directory" : "File"}]`;
  const command =
    "$ErrorActionPreference = 'Stop'; " +
    `$path = $env:${WINDOWS_OWNER_QUERY_PATH_ENV}; ` +
    `$acl = ${type}::GetAccessControl($path); ` +
    `foreach ($sid in $env:${WINDOWS_PURGE_SIDS_ENV}.Split(',')) { ` +
    "$acl.PurgeAccessRules([System.Security.Principal.SecurityIdentifier]$sid) }; " +
    `${type}::SetAccessControl($path, $acl)`;
  await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      env: {
        ...process.env,
        [WINDOWS_OWNER_QUERY_PATH_ENV]: targetPath,
        [WINDOWS_PURGE_SIDS_ENV]: sids.join(","),
      },
      windowsHide: true,
    },
  );
}

/**
 * Windows propagates a directory's ACL edit to its children without a lock, so
 * a concurrent child edit can be overwritten and regain inherited entries.
 */
function serializeWindowsAclEdit(edit: () => Promise<void>): Promise<void> {
  const result = windowsAclEditTail.then(edit);
  windowsAclEditTail = result.catch(() => undefined);
  return result;
}

async function applyWindowsOwnerOnlyAcl(
  targetPath: string,
  kind: OwnerOnlyPathKind,
  owner: string,
): Promise<void> {
  const { stdout: beforeOutput } = await execFileAsync("icacls", [targetPath], {
    windowsHide: true,
  });
  const removals = planWindowsAclRemovals(
    parseWindowsIcaclsOutput(beforeOutput, targetPath),
    owner,
  );
  await execFileAsync(
    "icacls",
    buildWindowsSetOwnerIcaclsArgs(targetPath, owner),
    { windowsHide: true },
  );
  if (removals.unresolvedSids.length > 0) {
    await purgeWindowsAclSids(targetPath, kind, removals.unresolvedSids);
  }
  await execFileAsync(
    "icacls",
    buildOwnerOnlyIcaclsArgs(
      targetPath,
      owner,
      kind,
      removals.grantPrincipals,
      removals.denyPrincipals,
    ),
    { windowsHide: true },
  );
}

async function enforceWindowsOwnerOnlyPathPermissionsStrict(
  targetPath: string,
  kind: OwnerOnlyPathKind,
): Promise<void> {
  const stats = await fs.lstat(targetPath);
  if (stats.isSymbolicLink()) {
    throw new Error(
      `Owner-only ${kind} path is a symbolic link: ${targetPath}`,
    );
  }
  if (
    (kind === "file" && !stats.isFile()) ||
    (kind === "directory" && !stats.isDirectory())
  ) {
    throw new Error(`Owner-only path is not a ${kind}: ${targetPath}`);
  }

  const identity = await getWindowsCurrentIdentity();
  await serializeWindowsAclEdit(() =>
    applyWindowsOwnerOnlyAcl(targetPath, kind, identity.principal),
  );
  const ownerVerification = verifyWindowsObjectOwner(
    identity.sid,
    await getWindowsObjectOwnerSid(targetPath, kind),
  );
  if (!ownerVerification.valid) {
    throw new Error(
      `Owner-only Windows object-owner verification failed for ${targetPath}: ${ownerVerification.reason}`,
    );
  }
  const { stdout: afterOutput } = await execFileAsync("icacls", [targetPath], {
    windowsHide: true,
  });
  const aclVerification = verifyWindowsOwnerOnlyAcl(
    afterOutput,
    targetPath,
    identity.principal,
  );
  if (!aclVerification.valid) {
    throw new Error(
      `Owner-only Windows ACL verification failed for ${targetPath}: ${aclVerification.reason}`,
    );
  }
}

async function enforceWindowsOwnerOnlyFilePermissions(
  filePath: string,
  logPrefix: string,
): Promise<void> {
  try {
    await fs.access(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }

  try {
    await execFileAsync("icacls", buildOwnerOnlyIcaclsArgs(filePath), {
      windowsHide: true,
    });
  } catch (error) {
    console.warn(
      `${logPrefix} Failed to enforce owner-only ACL on ${filePath}:`,
      error,
    );
  }
}
