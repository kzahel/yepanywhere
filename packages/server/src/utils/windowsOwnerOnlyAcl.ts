import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { Socket } from "node:net";
import * as path from "node:path";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";

type WindowsPathKind = "file" | "directory";

interface WindowsAccessEntry {
  type: string;
  sid: string;
  mask: number;
  flags: string;
}

/** Owner and access list read back from the object after the edit. */
export interface WindowsSecurityDescriptor {
  user: string;
  owner: string;
  protected: boolean;
  /** `null` when the object has no DACL, which grants everyone access. */
  entries: WindowsAccessEntry[] | null;
}

interface PendingRequest {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
}

const FULL_CONTROL_MASK = 0x1f01ff;
const IDLE_TIMEOUT_MS = 30_000;
const STDERR_LIMIT = 2_048;

/**
 * Reads one `<kind> <base64 path>` request per line and answers each with one
 * line of JSON, until stdin closes or stays idle. Only .NET Framework types are used: cmdlets
 * depend on module discovery, which can fail in an inherited environment, and
 * `Add-Type` starts a compiler.
 *
 * The new descriptor starts empty instead of being edited from the old one, so
 * entries for unmapped SIDs, denies, and non-canonical lists need no handling.
 * One SetAccessControl call replaces the owner and the whole DACL.
 */
export const workerScript = (idleTimeoutMs: number) => `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User

function Assert-PlainPath($path, $directory) {
  $attributes = [IO.File]::GetAttributes($path)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Path is a reparse point' }
  if ([bool]($attributes -band [IO.FileAttributes]::Directory) -ne $directory) { throw 'Path has the wrong kind' }
}

function Set-OwnerOnly($path, $directory) {
  if ($directory) {
    $type = [IO.Directory]
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $inheritance = 'ContainerInherit, ObjectInherit'
  } else {
    $type = [IO.File]
    $security = [Security.AccessControl.FileSecurity]::new()
    $inheritance = 'None'
  }
  Assert-PlainPath $path $directory
  $security.SetAccessRuleProtection($true, $false)
  $security.SetOwner($user)
  $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $user, 'FullControl', $inheritance, 'None', 'Allow'))
  $type::SetAccessControl($path, $security)
  Assert-PlainPath $path $directory

  $acl = $type::GetAccessControl($path)
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  $entries = 'null'
  if ($null -ne $raw.DiscretionaryAcl) {
    $list = foreach ($ace in $raw.DiscretionaryAcl) {
      '{"type":"' + $ace.AceType + '","sid":"' + $ace.SecurityIdentifier.Value +
        '","mask":' + [int]$ace.AccessMask + ',"flags":"' + $ace.AceFlags + '"}'
    }
    $entries = '[' + ($list -join ',') + ']'
  }
  '{"user":"' + $user.Value + '","owner":"' + $raw.Owner.Value + '","protected":' +
    $acl.AreAccessRulesProtected.ToString().ToLowerInvariant() + ',"entries":' + $entries + '}'
}

$reader = [IO.StreamReader]::new([Console]::OpenStandardInput())
while ($true) {
  $read = $reader.ReadLineAsync()
  if (!$read.Wait(${idleTimeoutMs}) -or $null -eq $read.Result) { exit 0 }
  try {
    $kind, $encoded = $read.Result.Split(' ')
    $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
    $reply = Set-OwnerOnly $path ($kind -eq 'directory')
  } catch {
    $message = [Text.Encoding]::UTF8.GetBytes($_.Exception.GetBaseException().Message)
    $reply = '{"error":"' + [Convert]::ToBase64String($message) + '"}'
  }
  [Console]::Out.WriteLine($reply)
}
`;

class WindowsAclWorkerLostError extends Error {}

/** Exported for tests, which shorten the idle timeout or replace the script. */
export function startPowerShell(
  script = workerScript(IDLE_TIMEOUT_MS),
): ChildProcessWithoutNullStreams {
  const system = path.win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
  );
  return spawn(
    path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      // Windows cannot delete a running process's working directory.
      cwd: system,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

function parseReply(
  line: string,
  targetPath: string,
): WindowsSecurityDescriptor {
  const reply = JSON.parse(line) as WindowsSecurityDescriptor & {
    error?: string;
  };
  if (typeof reply.error === "string") {
    const reason = Buffer.from(reply.error, "base64").toString("utf8");
    throw new Error(`Windows ACL edit failed for ${targetPath}: ${reason}`);
  }
  return reply;
}

/**
 * One PowerShell process that applies owner-only ACLs, because starting
 * PowerShell costs far more than the edit. It starts on first use, keeps this
 * process alive only while a request is pending, and exits when idle or when
 * its stdin closes with this process.
 *
 * Requests run one at a time. Windows propagates a directory's ACL edit to its
 * children without a lock, so a concurrent child edit can be overwritten and
 * regain inherited entries.
 */
export class WindowsOwnerOnlyAclWorker {
  private child: ChildProcessWithoutNullStreams | undefined;
  private pending: PendingRequest | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly startProcess: () => ChildProcessWithoutNullStreams = () =>
      startPowerShell(),
  ) {}

  /** Replace the owner and DACL, then return what the object now carries. */
  enforce(
    targetPath: string,
    kind: WindowsPathKind,
  ): Promise<WindowsSecurityDescriptor> {
    const encoded = Buffer.from(path.resolve(targetPath)).toString("base64");
    const result = this.tail
      .then(() => this.request(`${kind} ${encoded}\n`))
      .then((line) => parseReply(line, targetPath));
    this.tail = result.catch(() => undefined);
    return result;
  }

  private request(request: string): Promise<string> {
    return this.exchange(request).catch((error: unknown) => {
      // The worker can reach its idle timeout just as a request is sent. The
      // edit is idempotent, so repeat it once on a new worker.
      if (error instanceof WindowsAclWorkerLostError) {
        return this.exchange(request);
      }
      throw error;
    });
  }

  private async exchange(request: string): Promise<string> {
    this.child ??= runOutsideRequestContext(() => this.start());
    const child = this.child;
    child.ref();
    try {
      return await new Promise<string>((resolve, reject) => {
        this.pending = { resolve, reject };
        child.stdin.write(request);
      });
    } finally {
      this.pending = undefined;
      child.unref();
    }
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = this.startProcess();
    let output = "";
    let stderr = "";
    const lost = (reason: string) => {
      if (this.child !== child) return;
      this.child = undefined;
      const detail = stderr.trim();
      this.pending?.reject(
        new WindowsAclWorkerLostError(
          `Windows ACL worker ${reason}${detail ? `: ${detail}` : ""}`,
        ),
      );
    };
    child.on("error", (error) => lost(`failed: ${error.message}`));
    child.once("exit", (code, signal) => lost(`exited (${signal ?? code})`));
    // A closed pipe is followed by the exit event, which carries the reason.
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      const end = output.indexOf("\n");
      if (end < 0) return;
      const line = output.slice(0, end);
      output = output.slice(end + 1);
      if (this.child === child) this.pending?.resolve(line);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_LIMIT);
    });
    // The child's own reference tracks pending requests; its pipes never do.
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      (stream as Partial<Socket>).unref?.();
    }
    return child;
  }
}

/**
 * Require the current user to own the object and to hold its only access
 * entry: explicit, protected from inheritance, and granting full control.
 */
export function verifyWindowsOwnerOnlyDescriptor(
  descriptor: WindowsSecurityDescriptor,
  kind: WindowsPathKind,
): { valid: true } | { valid: false; reason: string } {
  const { user, owner, entries } = descriptor;
  const invalid = (reason: string) => ({ valid: false as const, reason });
  if (!user || owner !== user) {
    return invalid(`Object owner ${owner} is not the current Windows identity`);
  }
  if (!Array.isArray(entries)) return invalid("Object has no DACL");
  if (descriptor.protected !== true) {
    return invalid("ACL still inherits access from its parent");
  }
  const other = entries.find(({ sid }) => sid !== user);
  if (other) return invalid(`ACL retains an entry for ${other.sid}`);
  const [entry] = entries;
  if (!entry || entries.length !== 1) {
    return invalid(`ACL has ${entries.length} owner entries instead of one`);
  }
  if (entry.type !== "AccessAllowed") {
    return invalid(`ACL retains an owner ${entry.type} entry`);
  }
  if (entry.mask !== FULL_CONTROL_MASK) {
    return invalid("ACL does not grant owner full control");
  }
  const flags =
    kind === "directory" ? "ObjectInherit, ContainerInherit" : "None";
  if (entry.flags !== flags) {
    return invalid(`ACL owner entry has unexpected flags ${entry.flags}`);
  }
  return { valid: true };
}
