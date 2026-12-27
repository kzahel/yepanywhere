import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { retryWindowsFileContention } from "./windows-file-contention.mjs";

export { retryWindowsFileContention } from "./windows-file-contention.mjs";

const PROCESS_SOURCE = `
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;

public static class YaWindowsProcess {
  const uint ProcessQueryLimitedInformation = 0x1000;
  const uint Synchronize = 0x100000;
  const uint ProcessSetQuota = 0x100;
  const uint ProcessTerminate = 1;
  const int ErrorAccessDenied = 5;
  const int ErrorInvalidParameter = 87;
  const uint WaitObject0 = 0;
  const uint WaitTimeout = 258;
  const int SystemProcessInformation = 5;
  const int StatusInfoLengthMismatch = unchecked((int)0xC0000004);
  const int MaxProcessSnapshotBytes = 64 * 1024 * 1024;

  // Prefix of SYSTEM_PROCESS_INFORMATION through UniqueProcessId. Sequential
  // layout preserves the native alignment of the UNICODE_STRING buffer.
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInformation {
    public uint NextEntryOffset, NumberOfThreads;
    public long WorkingSetPrivateSize;
    public uint HardFaultCount, NumberOfThreadsHighWatermark;
    public ulong CycleTime;
    public long CreateTime, UserTime, KernelTime;
    public ushort ImageNameLength, ImageNameMaximumLength;
    public IntPtr ImageNameBuffer;
    public int BasePriority;
    public IntPtr UniqueProcessId;
  }

  [DllImport("ntdll.dll")]
  static extern int NtQuerySystemInformation(int informationClass, IntPtr buffer,
    int bufferLength, out int returnLength);

  [StructLayout(LayoutKind.Sequential)]
  struct FileTime { public uint Low, High; }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint targetPid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr handle, out FileTime created,
    out FileTime exited, out FileTime kernel, out FileTime user);
  [DllImport("kernel32.dll", SetLastError = true)]
  internal static extern bool CloseHandle(IntPtr handle);

  static IntPtr Open(uint access, uint targetPid) {
    IntPtr handle = OpenProcess(access, false, targetPid);
    if (handle != IntPtr.Zero) return handle;
    int error = Marshal.GetLastWin32Error();
    if (error == ErrorInvalidParameter) return IntPtr.Zero;
    if (error == ErrorAccessDenied)
      throw new Win32Exception(error, "Inaccessible process " + targetPid + " start identity");
    throw new Win32Exception(error, "OpenProcess failed for process " + targetPid + " (Win32 " + error + ")");
  }

  internal static string ReadHandle(IntPtr handle) {
    uint result = WaitForSingleObject(handle, 0);
    if (result == WaitObject0) return null;
    if (result != WaitTimeout) throw new Win32Exception(Marshal.GetLastWin32Error(), "Process wait failed");
    FileTime created, exited, kernel, user;
    if (!GetProcessTimes(handle, out created, out exited, out kernel, out user))
      throw new Win32Exception(Marshal.GetLastWin32Error(), "GetProcessTimes failed");
    ulong ticks = ((ulong)created.High << 32) | created.Low;
    return "win32:" + ticks.ToString(CultureInfo.InvariantCulture);
  }

  public static string Read(uint targetPid) {
    try { return ReadWithHandle(targetPid); }
    catch (Win32Exception error) {
      if (error.NativeErrorCode != ErrorAccessDenied) throw;
      return ReadFromProcessSnapshot(targetPid);
    }
  }

  static string ReadFromProcessSnapshot(uint targetPid) {
    int capacity = 64 * 1024;
    while (capacity <= MaxProcessSnapshotBytes) {
      IntPtr buffer = Marshal.AllocHGlobal(capacity);
      try {
        int length;
        int status = NtQuerySystemInformation(SystemProcessInformation, buffer, capacity, out length);
        if (status == StatusInfoLengthMismatch) {
          capacity = Math.Max(capacity * 2, length);
          continue;
        }
        if (status != 0)
          throw new InvalidOperationException("Process snapshot failed (NTSTATUS 0x" + status.ToString("X8") + ")");
        if (length > capacity)
          throw new InvalidOperationException("Process snapshot exceeds its buffer");

        int prefixSize = Marshal.SizeOf(typeof(ProcessInformation));
        for (int offset = 0; offset <= length - prefixSize;) {
          var entry = (ProcessInformation)Marshal.PtrToStructure(
            IntPtr.Add(buffer, offset), typeof(ProcessInformation));
          if (entry.UniqueProcessId == (IntPtr)targetPid)
            return "win32:" + entry.CreateTime.ToString(CultureInfo.InvariantCulture);
          if (entry.NextEntryOffset == 0) return null;
          if (entry.NextEntryOffset < prefixSize || entry.NextEntryOffset > length - offset)
            break;
          offset += (int)entry.NextEntryOffset;
        }
        throw new InvalidOperationException("Invalid process snapshot layout");
      } finally { Marshal.FreeHGlobal(buffer); }
    }
    throw new InvalidOperationException("Process snapshot exceeds its size limit");
  }

  static string ReadWithHandle(uint targetPid) {
    IntPtr query = Open(ProcessQueryLimitedInformation, targetPid);
    if (query == IntPtr.Zero) return null;
    try {
      // The query handle pins the PID while we acquire the SYNCHRONIZE right
      // required by WaitForSingleObject. Wait and GetProcessTimes use one handle.
      IntPtr handle = Open(ProcessQueryLimitedInformation | Synchronize, targetPid);
      if (handle == IntPtr.Zero) return null;
      try { return ReadHandle(handle); }
      finally { CloseHandle(handle); }
    } finally { CloseHandle(query); }
  }

  internal static IntPtr OpenForAssignment(uint targetPid) {
    return Open(ProcessSetQuota | ProcessTerminate | ProcessQueryLimitedInformation | Synchronize, targetPid);
  }
}
`;

const JOB_SOURCE = `
public sealed class YaWindowsJobs : IDisposable {
  const int BasicProcessIdList = 3;
  const int AssociateCompletionPortInformation = 7;
  const int ExtendedLimitInformation = 9;
  const uint ActiveProcessZero = 4;
  const uint KillOnJobClose = 0x2000;
  const uint JobQuery = 4;
  const uint JobTerminate = 8;
  const int ErrorFileNotFound = 2;
  const int ErrorMoreData = 234;
  const int ErrorAlreadyExists = 183;

  [StructLayout(LayoutKind.Sequential)]
  struct Association { public IntPtr Key, Port; }

  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr securityAttributes, string name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int informationClass,
    IntPtr buffer, uint length, IntPtr returnLength);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int informationClass,
    ref Association association, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int informationClass,
    ref ExtendedLimits limits, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, uint concurrency);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message,
    out IntPtr key, out IntPtr overlapped, uint milliseconds);

  sealed class Job {
    public IntPtr Handle, Key;
    public bool Armed;
  }

  readonly Dictionary<string, Job> jobs = new Dictionary<string, Job>();
  readonly Dictionary<IntPtr, string> names = new Dictionary<IntPtr, string>();
  readonly object outputLock = new object();
  readonly System.Web.Script.Serialization.JavaScriptSerializer json =
    new System.Web.Script.Serialization.JavaScriptSerializer();
  readonly IntPtr port;
  int nextKey;
  bool disposed;

  YaWindowsJobs() {
    port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
    if (port == IntPtr.Zero) throw LastError("CreateIoCompletionPort");
    new Thread(ReadCompletions) { IsBackground = true }.Start();
  }

  static Win32Exception NativeError(string operation, int code) {
    return new Win32Exception(code, operation + " failed (Win32 " + code + ")");
  }

  static Win32Exception LastError(string operation) {
    return NativeError(operation, Marshal.GetLastWin32Error());
  }

  void Write(object message) {
    lock (outputLock) Console.WriteLine(json.Serialize(message));
  }

  void ReadCompletions() {
    uint message;
    IntPtr key, overlapped;
    while (GetQueuedCompletionStatus(port, out message, out key, out overlapped, uint.MaxValue)) {
      if (message != ActiveProcessZero) continue;
      lock (outputLock) {
        string name;
        if (names.TryGetValue(key, out name)) Write(new { type = "jobEmpty", jobName = name });
      }
    }
    // The port is closed only during disposal. Losing notifications otherwise
    // invalidates every job's cached liveness and must take the helper down.
    lock (outputLock) {
      if (!disposed) {
        Console.Error.WriteLine("GetQueuedCompletionStatus failed");
        Environment.Exit(1);
      }
    }
  }

  static uint[] QueryPids(IntPtr handle) {
    int capacity = 16;
    while (true) {
      int length = checked(8 + capacity * IntPtr.Size);
      IntPtr buffer = Marshal.AllocHGlobal(length);
      try {
        if (QueryInformationJobObject(handle, BasicProcessIdList, buffer, (uint)length, IntPtr.Zero)) {
          int count = Marshal.ReadInt32(buffer, 4);
          uint[] pids = new uint[count];
          for (int index = 0; index < count; index++)
            pids[index] = checked((uint)Marshal.ReadIntPtr(buffer, 8 + index * IntPtr.Size).ToInt64());
          return pids;
        }
        int error = Marshal.GetLastWin32Error();
        if (error != ErrorMoreData) throw NativeError("QueryInformationJobObject", error);
        capacity = checked(capacity * 2);
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }

  static void Terminate(IntPtr handle, int verifyMs) {
    if (!TerminateJobObject(handle, 1)) throw LastError("TerminateJobObject");
    Stopwatch timer = Stopwatch.StartNew();
    while (QueryPids(handle).Length != 0) {
      long remaining = verifyMs - timer.ElapsedMilliseconds;
      if (remaining <= 0) throw new TimeoutException("Windows Job still has active processes after termination");
      Thread.Sleep((int)Math.Min(remaining, 10));
    }
  }

  static IntPtr OpenNamedJob(string name) {
    IntPtr handle = OpenJobObjectW(JobTerminate | JobQuery, false, name);
    if (handle != IntPtr.Zero) return handle;
    int error = Marshal.GetLastWin32Error();
    if (error == ErrorFileNotFound) return IntPtr.Zero;
    throw NativeError("OpenJobObjectW (" + name + ")", error);
  }

  public static bool IsNamedAlive(string name) {
    IntPtr handle = OpenNamedJob(name);
    if (handle == IntPtr.Zero) return false;
    try { return QueryPids(handle).Length != 0; }
    finally { YaWindowsProcess.CloseHandle(handle); }
  }

  public static void TerminateNamed(string name, int verifyMs) {
    IntPtr handle = OpenNamedJob(name);
    if (handle == IntPtr.Zero) return;
    try { Terminate(handle, verifyMs); }
    finally { YaWindowsProcess.CloseHandle(handle); }
  }

  object Assign(string name, uint targetPid) {
    // NULL security attributes create a non-inheritable Job handle.
    IntPtr handle = CreateJobObjectW(IntPtr.Zero, name);
    int error = Marshal.GetLastWin32Error();
    if (handle == IntPtr.Zero) throw NativeError("CreateJobObjectW", error);
    bool assigned = false;
    try {
      if (error == ErrorAlreadyExists) throw new InvalidOperationException("Windows Job already exists: " + name);
      IntPtr process = YaWindowsProcess.OpenForAssignment(targetPid);
      if (process == IntPtr.Zero) throw new InvalidOperationException("Process " + targetPid + " exited before Job assignment");
      string startTime;
      try {
        startTime = YaWindowsProcess.ReadHandle(process);
        if (startTime == null) throw new InvalidOperationException("Process " + targetPid + " exited before Job assignment");
        if (!AssignProcessToJobObject(handle, process)) throw LastError("AssignProcessToJobObject");
      } finally { YaWindowsProcess.CloseHandle(process); }

      IntPtr key = new IntPtr(checked(++nextKey));
      Association association = new Association { Key = key, Port = port };
      if (!SetInformationJobObject(handle, AssociateCompletionPortInformation, ref association,
          (uint)Marshal.SizeOf(typeof(Association)))) throw LastError("Associate Job completion port");

      // A process can exit between assignment and completion-port association.
      bool alive = QueryPids(handle).Length != 0;
      jobs.Add(name, new Job { Handle = handle, Key = key });
      names.Add(key, name);
      assigned = true;
      return new { jobName = name, startTime = startTime, alive = alive };
    } finally { if (!assigned) YaWindowsProcess.CloseHandle(handle); }
  }

  void Arm(Job job) {
    ExtendedLimits limits = new ExtendedLimits();
    limits.Basic.LimitFlags = KillOnJobClose;
    if (!SetInformationJobObject(job.Handle, ExtendedLimitInformation, ref limits,
        (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) throw LastError("Set Job kill on close");
    job.Armed = true;
  }

  void Remove(string name, Job job) {
    lock (outputLock) names.Remove(job.Key);
    jobs.Remove(name);
    YaWindowsProcess.CloseHandle(job.Handle);
  }

  void Discard(string name) {
    Job job;
    if (!jobs.TryGetValue(name, out job)) return;
    if (job.Armed) throw new InvalidOperationException("Cannot discard armed Windows Job: " + name);
    Remove(name, job);
  }

  void TerminateOwned(string name, int verifyMs) {
    Job job;
    if (!jobs.TryGetValue(name, out job)) return;
    Terminate(job.Handle, verifyMs);
    Remove(name, job);
  }

  public void Dispose() {
    lock (outputLock) {
      disposed = true;
      names.Clear();
      foreach (Job job in jobs.Values) YaWindowsProcess.CloseHandle(job.Handle);
      jobs.Clear();
      YaWindowsProcess.CloseHandle(port);
    }
  }

  void Reply(long id, object result) { Write(new { id = id, result = result }); }

  void RunLoop() {
    var reader = new System.Web.Script.Serialization.JavaScriptSerializer();
    Write(new { type = "ready" });
    string line;
    while ((line = Console.ReadLine()) != null) {
      // Each direction has a single reader. Only serialization on stdout
      // shares the lock with the completion thread.
      var request = reader.Deserialize<Dictionary<string, object>>(line);
      long id = Convert.ToInt64(request["id"]);
      string op = (string)request["op"];
      if (op == "shutdown") return;
      try {
        if (op == "identity") { Reply(id, YaWindowsProcess.Read(Convert.ToUInt32(request["pid"]))); continue; }
        string name = (string)request["jobName"];
        switch (op) {
          case "assign":
            // Publish the initial state before an empty event for this key.
            lock (outputLock) Reply(id, Assign(name, Convert.ToUInt32(request["pid"])));
            break;
          case "arm": Arm(jobs[name]); Reply(id, null); break;
          case "discard": Discard(name); Reply(id, null); break;
          case "terminate": TerminateOwned(name, (int)request["verifyMs"]); Reply(id, null); break;
          case "query": Reply(id, QueryPids(jobs[name].Handle)); break;
          default: throw new InvalidOperationException("Unknown Windows Job helper operation: " + op);
        }
      } catch (Exception error) { Write(new { id = id, error = error.Message }); }
    }
  }

  public static void Run() {
    using (YaWindowsJobs manager = new YaWindowsJobs()) manager.RunLoop();
  }

  public static void Probe(string name) {
    using (YaWindowsJobs manager = new YaWindowsJobs())
    using (Process child = Process.Start(new ProcessStartInfo {
      FileName = Process.GetCurrentProcess().MainModule.FileName,
      Arguments = "-NoProfile -NonInteractive -Command Start-Sleep -Seconds 20",
      UseShellExecute = false,
      CreateNoWindow = true
    })) {
      try {
        lock (manager.outputLock) manager.Assign(name, (uint)child.Id);
        manager.Arm(manager.jobs[name]);
        manager.TerminateOwned(name, 1500);
        if (!child.WaitForExit(1500)) throw new TimeoutException("Windows Job probe member did not exit");
      } finally {
        if (!child.HasExited) {
          try { child.Kill(); }
          catch (InvalidOperationException) { if (!child.HasExited) throw; }
          if (!child.WaitForExit(1500)) throw new TimeoutException("Windows Job probe member cleanup timed out");
        }
      }
    }
  }
}
`;

const BOOTSTRAP = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    throw 'Windows provider process APIs require PowerShell FullLanguage mode'
  }
  $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
  & ([scriptblock]::Create($source))
} catch {
  [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
  exit 1
}
`;

const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  BOOTSTRAP,
];
const IDENTITY_TIMEOUT_MS = 15_000;
const JOB_START_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 5_000;
const RETAINED_TIMEOUT_IDS = 64;
const VERIFY_MS = 1_500;
const CLOSE_TIMEOUT_MS = 2_000;
const OUTPUT_LIMIT = 4 * 1024;
const ACCESS_TIMEOUT_MS = 15_000;
const ACCESS_OUTPUT_LIMIT = 256 * 1024;
const WORKER_EXIT_MS = 2_000;
const LOCAL_SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
const STDERR_TAIL_LIMIT = 8 * 1024;
const RPC_LINE_LIMIT = 1024 * 1024;
const JOB_NAME = /^Local\\ya-ph-[a-z0-9]{1,8}-[a-z0-9]{1,8}-[a-z0-9]{1,16}$/;

export function windowsPowerShellPath() {
  return win32.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function helperInput(command, jobs = false) {
  const source = `${PROCESS_SOURCE}${jobs ? JOB_SOURCE : ""}`;
  const references = jobs
    ? " -ReferencedAssemblies 'System.dll','System.Web.Extensions.dll'"
    : "";
  const script = `Add-Type${references} -TypeDefinition @'\n${source}\n'@\n${command}\n`;
  return `${Buffer.from(script, "utf8").toString("base64")}\n`;
}

/** A PowerShell expression for the value, whatever quotes it contains. */
function decodedJson(value) {
  const encoded = Buffer.from(JSON.stringify(value)).toString("base64");
  return `(ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))))`;
}

function validatePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff)
    throw new Error("Invalid process id");
}

function identityInput(pid) {
  validatePid(pid);
  return helperInput(`
$targetPid = [uint32]${pid}
$identity = [YaWindowsProcess]::Read($targetPid)
if ($null -eq $identity) { [Console]::WriteLine('null') }
else { [Console]::WriteLine('"' + $identity + '"') }
`);
}

function parseIdentity(identity, pid) {
  if (identity === null) return null;
  if (
    typeof identity !== "string" ||
    !/^win32:(?:0|[1-9][0-9]{0,19})$/.test(identity) ||
    BigInt(identity.slice(6)) > 0xffffffffffffffffn
  ) {
    throw new Error(`Ambiguous process ${pid} start identity`);
  }
  return identity;
}

function parseColdIdentity(stdout, pid) {
  let identity;
  try {
    identity = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Ambiguous process ${pid} start identity`, {
      cause: error,
    });
  }
  return parseIdentity(identity, pid);
}

function powerShellEnv(env = process.env) {
  const temporary = tmpdir();
  return {
    ...env,
    LOCALAPPDATA: env.LOCALAPPDATA || temporary,
    PSModuleAnalysisCachePath: join(temporary, "ya-ps-module-analysis-cache"),
  };
}

function helperOptions(timeout) {
  return {
    env: powerShellEnv(),
    encoding: "utf8",
    maxBuffer: OUTPUT_LIMIT,
    timeout,
    windowsHide: true,
  };
}

export function readWindowsProcessStartTime(pid) {
  let stdout;
  try {
    stdout = execFileSync(windowsPowerShellPath(), POWERSHELL_ARGS, {
      ...helperOptions(IDENTITY_TIMEOUT_MS),
      stdio: ["pipe", "pipe", "pipe"],
      input: identityInput(pid),
    });
  } catch (error) {
    throw reportedHelperError(error, error.stderr, IDENTITY_TIMEOUT_MS);
  }
  return parseColdIdentity(stdout, pid);
}

function reportedHelperError(error, stderr, timeout) {
  if (error.name === "AbortError") return error;
  if (error.code === "ETIMEDOUT" || (error.killed && error.code === null)) {
    return new Error(
      `Windows provider process probe timed out after ${timeout} ms`,
      { cause: error },
    );
  }
  const detail = stderr?.trim();
  return detail ? new Error(detail, { cause: error }) : error;
}

function runHelper(input, timeout, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      windowsPowerShellPath(),
      POWERSHELL_ARGS,
      { ...helperOptions(timeout), signal },
      (error, stdout, stderr) => {
        if (error) reject(reportedHelperError(error, stderr, timeout));
        else resolve(stdout);
      },
    );
    // execFile's callback owns child failure, including early exit and abort.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function readWindowsProcessStartTimeAsync(pid, signal) {
  return parseColdIdentity(
    await runHelper(identityInput(pid), IDENTITY_TIMEOUT_MS, signal),
    pid,
  );
}

export function formatWindowsJobName(dirHash8, descriptorId8, runtimeId16) {
  const parts = [dirHash8, descriptorId8, runtimeId16].map((part, index) =>
    part
      .replace(/[^a-z0-9]/gi, "")
      .toLowerCase()
      .slice(0, index === 2 ? 16 : 8),
  );
  const name = `Local\\ya-ph-${parts.join("-")}`;
  validateJobName(name);
  return name;
}

function validateJobName(jobName) {
  if (typeof jobName !== "string" || !JOB_NAME.test(jobName))
    throw new Error("Invalid Windows provider Job name");
}

function validateVerifyMs(verifyMs) {
  if (
    !Number.isInteger(verifyMs) ||
    verifyMs < 0 ||
    verifyMs > 0x7fffffff - JOB_START_TIMEOUT_MS
  )
    throw new Error("Invalid Windows Job verification timeout");
}

export function probeWindowsJobCapability() {
  if (process.platform !== "win32" || process.versions.bun)
    return { supported: false, reason: "unsupported-platform" };
  const name = formatWindowsJobName("probe", String(process.pid), randomUUID());
  try {
    const stdout = execFileSync(windowsPowerShellPath(), POWERSHELL_ARGS, {
      ...helperOptions(JOB_START_TIMEOUT_MS),
      stdio: ["pipe", "pipe", "pipe"],
      input: helperInput(
        `[YaWindowsJobs]::Probe('${name}')\n[Console]::WriteLine('verified')`,
        true,
      ),
    });
    if (stdout.trim().split(/\r?\n/).at(-1) !== "verified")
      throw new Error("Missing Windows Job capability verification");
    return { supported: true };
  } catch (error) {
    const reason = error.stderr?.trim() || error.message;
    return {
      supported: false,
      reason: `Windows Job capability probe failed: ${reason}`,
    };
  }
}

export async function isNamedWindowsJobAlive(jobName) {
  validateJobName(jobName);
  const stdout = await runHelper(
    helperInput(
      `[Console]::WriteLine([YaWindowsJobs]::IsNamedAlive('${jobName}'))`,
      true,
    ),
    JOB_START_TIMEOUT_MS,
  );
  switch (stdout.trim()) {
    case "True":
      return true;
    case "False":
      return false;
    default:
      throw new Error(`Ambiguous Windows Job liveness for ${jobName}`);
  }
}

/**
 * Reap what a dead host's descriptor recorded. A destroyed Job is absent, but
 * its leader is checked too: Job names are local to one logon session, so a
 * missing name alone does not prove that a worker elsewhere has exited.
 */
export async function reapRecordedWindowsJobs(targets, verifyMs = VERIFY_MS) {
  if (targets.length === 0) return;
  validateVerifyMs(verifyMs);
  const records = targets.map((target) => {
    if (target.jobName !== undefined) validateJobName(target.jobName);
    validatePid(target.processGroupId);
    return {
      job: target.jobName ?? "",
      pid: target.processGroupId,
      start: target.leaderStartTime,
    };
  });
  const stdout = await runHelper(
    helperInput(
      `
$records = ${decodedJson(records)}
$failures = @()
foreach ($record in $records) {
  try {
    if ($record.job) { [YaWindowsJobs]::TerminateNamed($record.job, ${verifyMs}) }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ([YaWindowsProcess]::Read([uint32]$record.pid) -eq $record.start) {
      if (-not $record.job -or $timer.ElapsedMilliseconds -ge ${verifyMs}) {
        throw "Provider worker $($record.pid) is still running outside a recoverable Windows Job"
      }
      [Threading.Thread]::Sleep(10)
    }
  } catch { $failures += $_.Exception.GetBaseException().Message }
}
if ($failures.Count) { throw ($failures -join '; ') }
[Console]::WriteLine('reaped')
`,
      true,
    ),
    JOB_START_TIMEOUT_MS + 2 * verifyMs * targets.length,
  );
  if (stdout.trim() !== "reaped")
    throw new Error("Unverified Windows Job recovery");
}

export async function terminateNamedWindowsJob(jobName, verifyMs = VERIFY_MS) {
  validateJobName(jobName);
  validateVerifyMs(verifyMs);
  const stdout = await runHelper(
    helperInput(
      `[YaWindowsJobs]::TerminateNamed('${jobName}', ${verifyMs})\n[Console]::WriteLine('terminated')`,
      true,
    ),
    JOB_START_TIMEOUT_MS + verifyMs,
  );
  if (stdout.trim() !== "terminated")
    throw new Error(`Unverified Windows Job cleanup for ${jobName}`);
}

async function waitForExit(exited, timeoutMs) {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(() => resolve(false), timeoutMs);
  try {
    return await Promise.race([exited, promise]);
  } finally {
    clearTimeout(timer);
  }
}

export class WindowsJobManager {
  #child;
  #exited;
  #closing;
  #failure;
  #ready = false;
  #requestQueue = [];
  #pending;
  #timedOutReads = new Set();
  #ignoredReplyThrough = 0;
  #aliveJobs = new Set();
  #exitListeners = new Set();
  #nextId = 0;
  #stdout = "";
  #stderr = Buffer.alloc(0);

  async start({ timeoutMs = JOB_START_TIMEOUT_MS } = {}) {
    if (this.#child || this.#closing)
      throw new Error("Windows Job helper has already started or closed");
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 0x7fffffff
    )
      throw new Error("Invalid Windows Job helper startup timeout");
    const child = spawn(windowsPowerShellPath(), POWERSHELL_ARGS, {
      env: powerShellEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;
    this.#exited = new Promise((resolve) => {
      child.once("exit", () => resolve(true));
      child.once("close", () => resolve(true));
    });
    child.on("error", (error) => this.#fail(error));
    child.once("exit", (code, signal) => {
      const stderr = this.#stderr.toString().trim();
      this.#fail(
        new Error(
          `Windows Job helper exited (${signal ?? code})${stderr ? `: ${stderr}` : ""}`,
        ),
      );
    });
    child.stdin.on("error", (error) => this.#fail(error));
    child.stdout.on("error", (error) => this.#fail(error));
    child.stdout
      .setEncoding("utf8")
      .on("data", (chunk) => this.#receive(chunk));
    child.stderr.on("data", (chunk) => {
      const tail = chunk.subarray(-STDERR_TAIL_LIMIT);
      this.#stderr = Buffer.concat([
        this.#stderr.subarray(
          Math.max(0, this.#stderr.length + tail.length - STDERR_TAIL_LIMIT),
        ),
        tail,
      ]);
    });

    try {
      await this.#enqueue(
        0,
        "startup",
        timeoutMs,
        helperInput("[YaWindowsJobs]::Run()", true),
        () => {
          this.#ready = true;
        },
      );
    } catch (error) {
      try {
        await this.close();
      } catch (closeError) {
        throw new AggregateError(
          [error, closeError],
          "Windows Job helper startup and cleanup failed",
        );
      }
      throw error;
    }
  }

  async createAndAssignUnarmed(jobName, pid) {
    validatePid(pid);
    return this.#request("assign", jobName, { pid }, (result) => {
      if (result?.jobName !== jobName || typeof result.alive !== "boolean")
        throw new Error("Invalid Windows Job assignment reply");
      const startTime = parseIdentity(result.startTime, pid);
      if (startTime === null)
        throw new Error("Missing Windows Job assignment identity");
      if (result.alive) this.#aliveJobs.add(jobName);
      return { jobName, startTime };
    });
  }

  async armKillOnClose(jobName) {
    await this.#request("arm", jobName);
  }

  async discardUnarmed(jobName) {
    await this.#request("discard", jobName, {}, (result) =>
      this.#remove(jobName, result),
    );
  }

  isJobAlive(jobName) {
    return this.#aliveJobs.has(jobName);
  }

  async terminateJob(jobName, verifyMs = VERIFY_MS) {
    validateVerifyMs(verifyMs);
    await this.#request(
      "terminate",
      jobName,
      { verifyMs },
      (result) => this.#remove(jobName, result),
      REQUEST_TIMEOUT_MS + verifyMs,
    );
  }

  async queryJobPids(jobName) {
    return this.#request("query", jobName, {}, (result) => {
      if (!Array.isArray(result))
        throw new Error("Invalid Windows Job PID list");
      for (const pid of result) validatePid(pid);
      return result;
    });
  }

  async readProcessStartTime(pid) {
    validatePid(pid);
    return this.#request("identity", undefined, { pid }, (result) =>
      parseIdentity(result, pid),
    );
  }

  /** False once the helper, and with it every armed Job handle, is gone. */
  get running() {
    return this.#ready;
  }

  onUnexpectedExit(listener) {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  close() {
    this.#closing ??= this.#closeHelper();
    return this.#closing;
  }

  async #closeHelper() {
    this.#ready = false;
    this.#aliveJobs.clear();
    this.#exitListeners.clear();
    this.#rejectPending(new Error("Windows Job helper closed"));
    if (!this.#child) return;
    try {
      this.#child.stdin.end();
      if (await waitForExit(this.#exited, CLOSE_TIMEOUT_MS)) return;
      this.#child.kill();
      if (!(await waitForExit(this.#exited, CLOSE_TIMEOUT_MS)))
        throw new Error("Windows Job helper did not exit after termination");
    } finally {
      // A helper child such as csc.exe can retain pipes briefly after a kill.
      this.#child.stdin.destroy();
      this.#child.stdout.destroy();
      this.#child.stderr.destroy();
    }
  }

  #remove(jobName, result) {
    this.#expectAck(result);
    this.#aliveJobs.delete(jobName);
  }

  #expectAck(result) {
    if (result !== null) throw new Error("Invalid Windows Job acknowledgment");
  }

  #request(
    op,
    jobName,
    fields = {},
    accept = this.#expectAck,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ) {
    if (jobName !== undefined) validateJobName(jobName);
    if (!this.#ready)
      throw this.#failure ?? new Error("Windows Job helper is not running");
    const id = ++this.#nextId;
    return this.#enqueue(
      id,
      op,
      timeoutMs,
      `${JSON.stringify({ id, op, jobName, ...fields })}\n`,
      accept,
    );
  }

  #enqueue(id, op, timeoutMs, input, accept) {
    const { promise, resolve, reject } = Promise.withResolvers();
    this.#requestQueue.push({
      id,
      op,
      timeoutMs,
      input,
      accept,
      resolve,
      reject,
    });
    this.#dispatchNext();
    return promise;
  }

  #dispatchNext() {
    if (this.#pending || this.#failure || this.#closing) return;
    const next = this.#requestQueue.shift();
    if (!next) return;
    this.#pending = next;
    next.timer = setTimeout(() => this.#requestTimedOut(next), next.timeoutMs);
    try {
      this.#child.stdin.write(next.input);
    } catch (error) {
      this.#fail(error);
    }
  }

  #requestTimedOut(request) {
    const { id, op } = request;
    const error = new Error(`Windows Job helper ${op} timed out`);
    if (op !== "identity" && op !== "query") {
      this.#fail(error);
      return;
    }
    this.#timedOutReads.add(id);
    if (this.#timedOutReads.size > RETAINED_TIMEOUT_IDS) {
      // IDs increase with dispatch, so no active request can match an evicted ID.
      this.#ignoredReplyThrough = this.#timedOutReads.values().next().value;
      this.#timedOutReads.delete(this.#ignoredReplyThrough);
    }
    this.#pending = undefined;
    request.reject(error);
    this.#dispatchNext();
  }

  #receive(chunk) {
    if (this.#failure || this.#closing) return;
    const lines = (this.#stdout + chunk).split("\n");
    this.#stdout = lines.pop();
    try {
      if (this.#stdout.length > RPC_LINE_LIMIT)
        throw new Error("Oversized Windows Job helper output");
      for (const line of lines) {
        if (line.length > RPC_LINE_LIMIT)
          throw new Error("Oversized Windows Job helper output");
        this.#handleMessage(JSON.parse(line));
      }
    } catch (error) {
      this.#fail(
        new Error(`Invalid Windows Job helper output: ${error.message}`, {
          cause: error,
        }),
      );
    }
  }

  #handleMessage(message) {
    if (message?.type === "jobEmpty" && this.#ready) {
      validateJobName(message.jobName);
      this.#aliveJobs.delete(message.jobName);
      return;
    }
    const id = message?.type === "ready" ? 0 : message?.id;
    if (
      this.#timedOutReads.delete(id) ||
      (Number.isInteger(id) && id > 0 && id <= this.#ignoredReplyThrough)
    )
      return;
    const pending = this.#pending;
    if (!pending || pending.id !== id || (id === 0 && message.type !== "ready"))
      throw new Error("Unexpected Windows Job helper response");
    if (typeof message.error === "string" && id !== 0) {
      pending.reject(new Error(message.error));
    } else {
      pending.resolve(pending.accept(message.result));
    }
    clearTimeout(pending.timer);
    this.#pending = undefined;
    this.#dispatchNext();
  }

  #rejectPending(error) {
    if (this.#pending) {
      clearTimeout(this.#pending.timer);
      this.#pending.reject(error);
      this.#pending = undefined;
    }
    for (const queued of this.#requestQueue) queued.reject(error);
    this.#requestQueue.length = 0;
    this.#timedOutReads.clear();
  }

  #fail(error) {
    if (this.#failure || this.#closing) return;
    this.#failure = error;
    this.#ready = false;
    this.#aliveJobs.clear();
    this.#rejectPending(error);
    // Timeouts leave mutation outcomes uncertain. Close the helper's armed
    // handles and report the loss so its owner can fence further launches.
    if (this.#child.exitCode === null && this.#child.signalCode === null)
      this.#child.kill();
    for (const listener of this.#exitListeners) listener(error);
  }
}

/**
 * A provider host's workers, each owned by one named Job. Liveness is cached
 * Job state, so the host's hot paths never start a process.
 */
export class WindowsWorkerJobs {
  #manager = new WindowsJobManager();
  #containments = new Set();
  #nameFor;

  constructor(nameFor) {
    this.#nameFor = nameFor;
  }

  async start(onLost) {
    this.#manager.onUnexpectedExit(onLost);
    await this.#manager.start();
  }

  isAlive(target) {
    return this.#manager.isJobAlive(target.jobName);
  }

  /** The Job's member PIDs, or undefined when the Job is already gone. */
  async memberPids(target) {
    try {
      return await this.#manager.queryJobPids(target.jobName);
    } catch {
      return undefined;
    }
  }

  async terminate(target) {
    try {
      await this.#manager.terminateJob(target.jobName);
    } catch (error) {
      if (this.#manager.running) throw error;
      // Losing the helper closed its armed handles. Verify from outside that
      // the kernel destroyed this Job instead of assuming it.
      await terminateNamedWindowsJob(target.jobName);
    }
  }

  /**
   * Put a just-spawned worker in an armed Job. Until this resolves the worker
   * must receive no launch input, so it can have started no provider. Rejects
   * with the worker stopped and its Job gone.
   */
  contain(child, runtimeId, assertAdmitted) {
    const containment = this.#contain(child, runtimeId, assertAdmitted);
    this.#containments.add(containment);
    const settled = () => this.#containments.delete(containment);
    containment.then(settled, settled);
    return containment;
  }

  async #contain(child, runtimeId, assertAdmitted) {
    const jobName = this.#nameFor(runtimeId);
    const assertUsable = () => {
      // libuv holds the process handle until exit is reported, so a null exit
      // state proves that this PID is still the process it spawned.
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          "Provider worker exited before Windows Job containment",
        );
      assertAdmitted();
    };
    let armed = false;
    try {
      const { startTime } = await this.#manager.createAndAssignUnarmed(
        jobName,
        child.pid,
      );
      assertUsable();
      await this.#manager.armKillOnClose(jobName);
      armed = true;
      assertUsable();
      return { processGroupId: child.pid, leaderStartTime: startTime, jobName };
    } catch (error) {
      // An unarmed Job may never have held this worker: close it, never
      // terminate it. A lost helper has already closed both kinds.
      const release = armed
        ? this.terminate({ jobName })
        : this.#manager.discardUnarmed(jobName);
      await release.catch(() => {});
      await stopUncontainedWorker(child);
      throw error;
    }
  }

  async close() {
    await Promise.allSettled(this.#containments);
    await this.#manager.close();
  }
}

async function stopUncontainedWorker(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => {
    child.once("exit", () => resolve(true));
  });
  child.kill();
  if (!(await waitForExit(exited, WORKER_EXIT_MS)))
    throw new Error("Provider worker survived failed Windows Job containment");
}

/**
 * Attach a new worker's listeners before containment awaits anything. The
 * returned function delivers held messages to the listeners added since.
 */
export function holdWorkerMessages(child) {
  const held = [];
  const hold = (message) => held.push(message);
  child.on("message", hold);
  child.stdin.on("error", () => {});
  return () => {
    child.off("message", hold);
    for (const message of held) child.emit("message", message);
  };
}

function pathPresent(path) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

// Reads each path's owner, reparse state and access rules by SID, which stay
// the same under a localized Windows. The first form secures a new directory.
const SECURE_DIRECTORY = `
  $icacls = [IO.Path]::Combine($env:SystemRoot, 'System32', 'icacls.exe')
  $output = & $icacls $path /inheritance:r /grant:r "*\${user}:(OI)(CI)F" /remove:g '*S-1-1-0' '*S-1-5-11' '*S-1-5-32-545' '*S-1-5-32-546' /Q
  if ($LASTEXITCODE -ne 0) { throw "icacls failed ($LASTEXITCODE): $output" }
`;
const READ_ACCESS = `
  $attributes = [IO.File]::GetAttributes($path)
  if ($attributes -band [IO.FileAttributes]::Directory) { $acl = [IO.Directory]::GetAccessControl($path) }
  else { $acl = [IO.File]::GetAccessControl($path) }
  $descriptor = New-Object Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorBinaryForm(), 0)
  $rules = $null
  if ($null -ne $descriptor.DiscretionaryAcl) {
    $rules = @(foreach ($ace in $descriptor.DiscretionaryAcl) {
      @{ type = [string]$ace.AceType; sid = $ace.SecurityIdentifier.Value }
    })
  }
  @{
    reparsePoint = [bool]($attributes -band [IO.FileAttributes]::ReparsePoint)
    owner = $descriptor.Owner.Value
    rules = $rules
  }
`;

function readWindowsAccess(paths, { secure = false } = {}) {
  const script = `
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$paths = ${decodedJson(paths)}
$entries = @(foreach ($path in $paths) {
${secure ? SECURE_DIRECTORY : ""}${READ_ACCESS}})
[Console]::WriteLine((ConvertTo-Json -Compress -Depth 5 -InputObject @{ user = $user; entries = $entries }))
`;
  let stdout;
  try {
    stdout = execFileSync(windowsPowerShellPath(), POWERSHELL_ARGS, {
      ...helperOptions(ACCESS_TIMEOUT_MS),
      maxBuffer: ACCESS_OUTPUT_LIMIT,
      stdio: ["pipe", "pipe", "pipe"],
      input: `${Buffer.from(script, "utf8").toString("base64")}\n`,
    });
  } catch (error) {
    throw reportedHelperError(error, error.stderr, ACCESS_TIMEOUT_MS);
  }
  const access = JSON.parse(stdout);
  if (
    typeof access.user !== "string" ||
    !Array.isArray(access.entries) ||
    access.entries.length !== paths.length
  )
    throw new Error("Ambiguous Windows access rules");
  return access;
}

/** Whether only this user, SYSTEM and Administrators can reach the object. */
export function isPrivateWindowsAccess(user, { reparsePoint, owner, rules }) {
  const trusted = [user, LOCAL_SYSTEM_SID, ADMINISTRATORS_SID];
  return (
    reparsePoint === false &&
    trusted.includes(owner) &&
    // A missing DACL grants everyone access.
    Array.isArray(rules) &&
    rules.every(({ type, sid }) =>
      type === "AccessDenied"
        ? sid !== user
        : type === "AccessAllowed" && trusted.includes(sid),
    )
  );
}

const verifiedDirectories = new Set();

function plainWindowsPath(path, type) {
  const stat = lstatSync(path, { bigint: true });
  if (type === "directory" ? !stat.isDirectory() : !stat.isFile())
    throw new Error(`Provider host path is not a ${type}: ${path}`);
  // JavaScript realpath keeps 8.3 names such as RUNNER~1; the native variant
  // expands them and would reject an ordinary directory.
  if (realpathSync(path).toLowerCase() !== win32.resolve(path).toLowerCase())
    throw new Error(`Provider host path passes through a link: ${path}`);
  return { path, key: `${stat.dev}:${stat.ino}:${path.toLowerCase()}` };
}

/**
 * Fail unless the directory, and each named file in it, is a plain owner-only
 * object. Reading access rules starts a process, so a directory this process
 * verified stays trusted until `fresh` asks again. Ask before trusting what
 * another process wrote.
 */
export function assertPrivateWindowsStorage(
  directory,
  files = [],
  { fresh = false } = {},
) {
  const parent = plainWindowsPath(directory, "directory");
  const children = files.map((path) => plainWindowsPath(path, "file"));
  if (!fresh && verifiedDirectories.has(parent.key)) return;
  verifiedDirectories.delete(parent.key);
  const targets = fresh ? [parent, ...children] : [parent];
  const { user, entries } = readWindowsAccess(targets.map(({ path }) => path));
  for (const [index, { path }] of targets.entries())
    if (!isPrivateWindowsAccess(user, entries[index]))
      throw new Error(`Provider host path is not private: ${path}`);
  verifiedDirectories.add(parent.key);
}

/**
 * Create the directory owner-only, or verify the one already there. An
 * existing directory is never repaired: someone else may have filled it. The
 * new one is secured under a private name first, so a concurrent start never
 * sees it before its access rules are in place.
 */
export function ensurePrivateWindowsDirectory(directory) {
  if (!pathPresent(directory)) {
    mkdirSync(win32.dirname(directory), { recursive: true });
    const staged = `${directory}.${process.pid}.${randomUUID()}.tmp`;
    mkdirSync(staged);
    try {
      const { user, entries } = readWindowsAccess([staged], { secure: true });
      if (!isPrivateWindowsAccess(user, entries[0]))
        throw new Error(`Cannot make provider host path private: ${directory}`);
      retryWindowsFileContention(() => {
        if (!pathPresent(directory)) renameSync(staged, directory);
      });
    } finally {
      // Present only if this failed or another start created the directory.
      rmSync(staged, { recursive: true, force: true });
    }
  }
  assertPrivateWindowsStorage(directory);
}

/** Forget verified directories, so the next check reads their access rules. */
export function resetVerifiedWindowsDirectories() {
  verifiedDirectories.clear();
}
