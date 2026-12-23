/**
 * 游戏模式轻量探针（C# 源码，首次运行时由系统 .NET Framework `csc.exe` 编译到 userData/native）。
 *
 * 相比常驻 PowerShell（~67 MiB 私有提交），编译后的探针只占约 12 MiB 私有提交；
 * 不依赖 PowerShell 模块 / Add-Type，直接持有父进程 SYNCHRONIZE 句柄，父进程退出即结束。
 */
export const GAME_MODE_HELPER_EXE = 'aurora-game-probe.exe'

export const GAME_MODE_HELPER_SOURCE = String.raw`
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

internal static class AuroraGameModeProbeHelper
{
  [DllImport("shell32.dll")] private static extern int SHQueryUserNotificationState(out int state);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry32 entry);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry32 entry);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("psapi.dll")] private static extern bool EmptyWorkingSet(IntPtr process);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct ProcessEntry32
  {
    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }

  private const uint TH32CS_SNAPPROCESS = 0x2;
  private const uint SYNCHRONIZE = 0x00100000;
  private const uint WAIT_TIMEOUT = 0x00000102;

  private static bool HasGameBarPresenceWriter()
  {
    IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) return false;
    try
    {
      ProcessEntry32 entry = new ProcessEntry32();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
      if (!Process32FirstW(snapshot, ref entry)) return false;
      do
      {
        if (string.Equals(entry.szExeFile, "GameBarPresenceWriter.exe", StringComparison.OrdinalIgnoreCase)) return true;
      }
      while (Process32NextW(snapshot, ref entry));
      return false;
    }
    finally { CloseHandle(snapshot); }
  }

  private static int Main(string[] args)
  {
    int pollMs = args.Length > 0 ? Math.Max(500, int.Parse(args[0])) : 2000;
    uint parentPid = uint.Parse(args[1]);
    try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch { }
    Console.OutputEncoding = Encoding.UTF8;
    IntPtr parent = OpenProcess(SYNCHRONIZE, false, parentPid);
    if (parent == IntPtr.Zero) return 2;
    try
    {
      EmptyWorkingSet(Process.GetCurrentProcess().Handle);
      int last = -1;
      while (true)
      {
        int state = 0;
        SHQueryUserNotificationState(out state);
        bool presence = HasGameBarPresenceWriter();
        int active = (presence || state == 3) ? 1 : 0;
        if (active != last)
        {
          string reason = state == 3 ? "fullscreen" : (presence ? "gamebar" : "none");
          Console.Out.WriteLine("AURORA_GAME|" + active + "|" + reason);
          Console.Out.Flush();
          last = active;
        }
        uint wait = WaitForSingleObject(parent, (uint)pollMs);
        if (wait != WAIT_TIMEOUT) break;
      }
    }
    finally { CloseHandle(parent); }
    return 0;
  }
}
`

/** 系统 .NET Framework v4 编译器候选路径（纯路径拼接，调用方注入 systemRoot 便于测试）。 */
export function gameModeCompilerCandidates(systemRoot: string): string[] {
  const root = systemRoot.trim() || 'C:\\Windows'
  return [
    `${root}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    `${root}\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe`,
  ]
}
