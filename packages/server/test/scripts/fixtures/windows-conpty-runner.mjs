import { spawn } from "node:child_process";
import { join } from "node:path";

// Use inbox Windows PowerShell's compiler even on headless CI. The two
// attributes attach the console and contain the entire tree before Node runs.
const source = `
using System;
using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ConPty {
  const int PseudoConsole = 0x20016, JobList = 0x2000D;
  const int ExtendedStartupInfoPresent = 0x80000, KillOnJobClose = 0x2000;

  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfoEx {
    public int Size;
    public IntPtr Reserved, Desktop, Title;
    public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
    public short ShowWindow, ReservedSize;
    public IntPtr ReservedBytes, Input, Output, Error, Attributes;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo {
    public IntPtr Process, Thread;
    public int Pid, Tid;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long ProcessTime, JobTime;
    public int Flags;
    public IntPtr MinWorkingSet, MaxWorkingSet;
    public int ProcessLimit;
    public IntPtr Affinity;
    public int Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public long Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
    public IntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long User, Kernel, PeriodUser, PeriodKernel;
    public int Faults, Total, Active, Terminated;
  }

  [DllImport("kernel32")]
  static extern int CreatePseudoConsole(int size, SafePipeHandle input,
    SafePipeHandle output, int flags, out IntPtr console);
  [DllImport("kernel32")]
  static extern void ClosePseudoConsole(IntPtr console);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count,
    int flags, ref IntPtr size);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, int flags,
    IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr length);
  [DllImport("kernel32")]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
  static extern bool CreateProcessW(string exe, StringBuilder command, IntPtr processAttrs,
    IntPtr threadAttrs, bool inherit, int flags, IntPtr env, string cwd,
    ref StartupInfoEx startup, out ProcessInfo child);
  [DllImport("kernel32", SetLastError=true)]
  static extern SafeFileHandle CreateJobObjectW(IntPtr attrs, IntPtr name);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool SetInformationJobObject(SafeFileHandle job, int kind,
    ref ExtendedLimits limits, int length);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool QueryInformationJobObject(SafeFileHandle job, int kind,
    out Accounting info, int length, IntPtr returned);
  [DllImport("kernel32", SetLastError=true)]
  static extern uint WaitForSingleObject(IntPtr handle, int timeout);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32")]
  static extern bool CloseHandle(IntPtr handle);

  static void Check(bool ok) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  static ProcessInfo Launch(string exe, string command, IntPtr console, SafeFileHandle job) {
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
    // STARTF_USESTDHANDLES with empty handles lets ConPTY supply all three.
    // Otherwise headless callers can pass PowerShell's redirected pipes through.
    var startup = new StartupInfoEx { Flags = 0x100, Size = Marshal.SizeOf(typeof(StartupInfoEx)) };
    startup.Attributes = Marshal.AllocHGlobal(size);
    IntPtr jobs = Marshal.AllocHGlobal(IntPtr.Size);
    try {
      Check(InitializeProcThreadAttributeList(startup.Attributes, 2, 0, ref size));
      try {
        // ConPTY takes the handle directly. JOB_LIST takes a pointer to an array.
        Marshal.WriteIntPtr(jobs, job.DangerousGetHandle());
        Check(UpdateProcThreadAttribute(startup.Attributes, 0, (IntPtr)PseudoConsole,
          console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
        Check(UpdateProcThreadAttribute(startup.Attributes, 0, (IntPtr)JobList,
          jobs, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
        ProcessInfo child;
        Check(CreateProcessW(exe, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
          false, ExtendedStartupInfoPresent, IntPtr.Zero, null, ref startup, out child));
        return child;
      } finally { DeleteProcThreadAttributeList(startup.Attributes); }
    } finally {
      Marshal.FreeHGlobal(jobs);
      Marshal.FreeHGlobal(startup.Attributes);
    }
  }

  public static void Run(string exe, string command) {
    using (var input = new AnonymousPipeServerStream(PipeDirection.Out))
    using (var output = new AnonymousPipeServerStream(PipeDirection.In))
    using (var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero)) {
      Check(!job.IsInvalid);
      var limits = new ExtendedLimits();
      limits.Basic.Flags = KillOnJobClose;
      Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
      IntPtr console;
      Marshal.ThrowExceptionForHR(CreatePseudoConsole(200 | (60 << 16),
        input.ClientSafePipeHandle, output.ClientSafePipeHandle, 0, out console));
      // ClosePseudoConsole itself can block on a full pipe. Drain through EOF.
      var drain = new Thread(() => output.CopyTo(Console.OpenStandardOutput()));
      drain.IsBackground = true;
      try {
        input.DisposeLocalCopyOfClientHandle();
        output.DisposeLocalCopyOfClientHandle();
        drain.Start();
        var child = Launch(exe, command, console, job);
        CloseHandle(child.Thread);
        try {
          Check(WaitForSingleObject(child.Process, -1) == 0);
          int code;
          Check(GetExitCodeProcess(child.Process, out code));
          if (code != 0) throw new Exception("ConPTY Node exited " + code);
          // A direct launcher exiting releases its IPC lease. Require the host
          // and helper to exit on their own before releasing the kill handle.
          Accounting info;
          do {
            Check(QueryInformationJobObject(job, 1, out info,
              Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
            if (info.Active != 0) Thread.Sleep(20);
          } while (info.Active != 0);
        } finally { CloseHandle(child.Process); }
      } finally {
        ClosePseudoConsole(console);
        drain.Join();
      }
    }
  }
}
`;

export function startConPty(script, { cwd, env, timeout, signal }) {
  const shell = join(
    process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const program = `
    if (process.stdout.isTTY !== true) throw new Error("ConPTY stdout is not a TTY");
    ${script}
  `;
  // Quote the --eval argument for the Windows argv parser, bypassing both shells.
  const command = `"${process.execPath}" --input-type=module -e "${program.replace(/(\\*)"/g, '$1$1\\"')}"`;
  const child = spawn(
    shell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition $env:YA_CONPTY_SOURCE
    Remove-Item Env:YA_CONPTY_SOURCE
    $command = $env:YA_CONPTY_COMMAND
    Remove-Item Env:YA_CONPTY_COMMAND
    [ConPty]::Run($env:YA_CONPTY_NODE, $command)`,
    ],
    {
      cwd,
      env: {
        ...env,
        YA_CONPTY_SOURCE: source,
        YA_CONPTY_NODE: process.execPath,
        YA_CONPTY_COMMAND: command,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // This also bounds Add-Type, native waits, drain and ClosePseudoConsole.
      // Terminating PowerShell closes the last Job handle on every failure path.
      timeout,
      signal,
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (data) => {
      output = (output + data).slice(-16384);
    });
  }
  const done = new Promise((resolve, reject) => {
    let failure;
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code, signal) => {
      if (failure) reject(failure);
      else if (code === 0) resolve(output);
      else
        reject(new Error(`ConPTY runner exited ${signal ?? code}\n${output}`));
    });
  });
  return {
    child,
    done,
    get output() {
      return output;
    },
  };
}
