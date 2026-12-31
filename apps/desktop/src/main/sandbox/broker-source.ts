/**
 * 内嵌的 Windows AppContainer broker（docs/06「命令执行策略与启动前复核」）。
 *
 * 主进程把两段源码写到 `<userData>/sandbox-host/`，用 Windows 自带的
 * `powershell.exe -NoProfile -File sandbox-broker.ps1 -BaseDir <dir>` 启动。
 * C# 源码保持 C# 5 语法（PowerShell 5.1 的 CodeDOM 编译器不支持字符串插值 / ?.）。
 * 传输为纯 ASCII NDJSON（stdout/stderr 负载一律 base64，字符串非 ASCII 走 `\uXXXX`）。
 */

export const BROKER_PS1 = `$ErrorActionPreference = 'Stop'
if (-not $env:AURORA_SANDBOX_BASE) { throw 'AURORA_SANDBOX_BASE is required' }
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -Path (Join-Path $PSScriptRoot 'SandboxBroker.cs')
[AuroraSandbox.Broker]::Run()
`

export const BROKER_CS = `
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

namespace AuroraSandbox
{
    public static class MiniJson
    {
        public static object Parse(string text)
        {
            int pos = 0;
            object value = ParseValue(text, ref pos);
            SkipWs(text, ref pos);
            if (pos != text.Length) throw new FormatException("Trailing JSON characters");
            return value;
        }

        static void SkipWs(string s, ref int p)
        {
            while (p < s.Length && char.IsWhiteSpace(s[p])) p++;
        }

        static object ParseValue(string s, ref int p)
        {
            SkipWs(s, ref p);
            if (p >= s.Length) throw new FormatException("Unexpected end of JSON");
            char c = s[p];
            if (c == '{') return ParseObject(s, ref p);
            if (c == '[') return ParseArray(s, ref p);
            if (c == '"') return ParseString(s, ref p);
            if (c == 't') { Expect(s, ref p, "true"); return true; }
            if (c == 'f') { Expect(s, ref p, "false"); return false; }
            if (c == 'n') { Expect(s, ref p, "null"); return null; }
            return ParseNumber(s, ref p);
        }

        static void Expect(string s, ref int p, string word)
        {
            if (string.CompareOrdinal(s, p, word, 0, word.Length) != 0)
                throw new FormatException("Invalid JSON literal");
            p += word.Length;
        }

        static Dictionary<string, object> ParseObject(string s, ref int p)
        {
            var result = new Dictionary<string, object>();
            p++;
            SkipWs(s, ref p);
            if (p < s.Length && s[p] == '}') { p++; return result; }
            while (true)
            {
                SkipWs(s, ref p);
                string key = ParseString(s, ref p);
                SkipWs(s, ref p);
                if (p >= s.Length || s[p] != ':') throw new FormatException("Expected colon");
                p++;
                result[key] = ParseValue(s, ref p);
                SkipWs(s, ref p);
                if (p >= s.Length) throw new FormatException("Unclosed object");
                if (s[p] == ',') { p++; continue; }
                if (s[p] == '}') { p++; return result; }
                throw new FormatException("Expected comma or brace");
            }
        }

        static List<object> ParseArray(string s, ref int p)
        {
            var result = new List<object>();
            p++;
            SkipWs(s, ref p);
            if (p < s.Length && s[p] == ']') { p++; return result; }
            while (true)
            {
                result.Add(ParseValue(s, ref p));
                SkipWs(s, ref p);
                if (p >= s.Length) throw new FormatException("Unclosed array");
                if (s[p] == ',') { p++; continue; }
                if (s[p] == ']') { p++; return result; }
                throw new FormatException("Expected comma or bracket");
            }
        }

        static string ParseString(string s, ref int p)
        {
            if (p >= s.Length || s[p] != '"') throw new FormatException("Expected string");
            p++;
            var sb = new StringBuilder();
            while (p < s.Length)
            {
                char c = s[p++];
                if (c == '"') return sb.ToString();
                if (c == '\\\\')
                {
                    if (p >= s.Length) throw new FormatException("Bad escape");
                    char e = s[p++];
                    switch (e)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\\\': sb.Append('\\\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\\b'); break;
                        case 'f': sb.Append('\\f'); break;
                        case 'n': sb.Append('\\n'); break;
                        case 'r': sb.Append('\\r'); break;
                        case 't': sb.Append('\\t'); break;
                        case 'u':
                            if (p + 4 > s.Length) throw new FormatException("Bad unicode escape");
                            sb.Append((char)Convert.ToUInt16(s.Substring(p, 4), 16));
                            p += 4;
                            break;
                        default: throw new FormatException("Unknown escape");
                    }
                }
                else sb.Append(c);
            }
            throw new FormatException("Unclosed string");
        }

        static object ParseNumber(string s, ref int p)
        {
            int start = p;
            while (p < s.Length && (char.IsDigit(s[p]) || s[p] == '-' || s[p] == '+' || s[p] == '.' || s[p] == 'e' || s[p] == 'E')) p++;
            string token = s.Substring(start, p - start);
            long l;
            if (long.TryParse(token, NumberStyles.Integer, CultureInfo.InvariantCulture, out l)) return l;
            double d;
            if (double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out d)) return d;
            throw new FormatException("Invalid number");
        }

        public static string Serialize(object value)
        {
            var sb = new StringBuilder();
            WriteValue(sb, value);
            return sb.ToString();
        }

        static void WriteValue(StringBuilder sb, object value)
        {
            if (value == null) { sb.Append("null"); return; }
            if (value is string) { WriteString(sb, (string)value); return; }
            if (value is bool) { sb.Append((bool)value ? "true" : "false"); return; }
            if (value is IDictionary)
            {
                sb.Append('{');
                bool first = true;
                foreach (DictionaryEntry entry in (IDictionary)value)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, Convert.ToString(entry.Key, CultureInfo.InvariantCulture));
                    sb.Append(':');
                    WriteValue(sb, entry.Value);
                }
                sb.Append('}');
                return;
            }
            if (value is IEnumerable && !(value is string))
            {
                sb.Append('[');
                bool first = true;
                foreach (object item in (IEnumerable)value)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteValue(sb, item);
                }
                sb.Append(']');
                return;
            }
            if (value is int || value is long || value is short || value is byte ||
                value is uint || value is ulong || value is double || value is float)
            {
                sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
                return;
            }
            WriteString(sb, Convert.ToString(value, CultureInfo.InvariantCulture));
        }

        static void WriteString(StringBuilder sb, string text)
        {
            sb.Append('"');
            foreach (char c in text)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\\\\""); break;
                    case '\\\\': sb.Append("\\\\\\\\"); break;
                    case '\\b': sb.Append("\\\\b"); break;
                    case '\\f': sb.Append("\\\\f"); break;
                    case '\\n': sb.Append("\\\\n"); break;
                    case '\\r': sb.Append("\\\\r"); break;
                    case '\\t': sb.Append("\\\\t"); break;
                    default:
                        if (c < 0x20 || c > 0x7e)
                            sb.Append("\\\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else
                            sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }
    }

    public static class Broker
    {
        const string K = "kernel32.dll", A = "advapi32.dll", U = "userenv.dll";
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
        [StructLayout(LayoutKind.Sequential)]
        struct Accounting
        {
            public long user, kernel, periodUser, periodKernel;
            public uint faults, total, active, terminated;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Capabilities { public IntPtr sid, permissions; public uint count, reserved; }

        [DllImport(K, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
        [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int length);
        [DllImport(K, SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int length, IntPtr written);
        [DllImport(K, SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
        [DllImport(K, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
        [DllImport(K, SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr id, IntPtr value, IntPtr size, IntPtr previous, IntPtr written);
        [DllImport(K)] static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport(K)] static extern bool CloseHandle(IntPtr handle);
        [DllImport(K)] static extern IntPtr LocalFree(IntPtr handle);
        [DllImport(K)] static extern uint WaitForSingleObject(IntPtr process, uint ms);
        [DllImport(K, SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
        [DllImport(K, SetLastError=true)] static extern bool CreatePipe(out IntPtr readPipe, out IntPtr writePipe, IntPtr pipeAttributes, int size);
        [DllImport(K, SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
        [DllImport(A, SetLastError=true)] static extern IntPtr FreeSid(IntPtr sid);
        [DllImport(U, CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern int CreateAppContainerProfile(string name, string displayName, string description, IntPtr caps, int count, out IntPtr sid);
        [DllImport(U, CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern int DeleteAppContainerProfile(string name);
        [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern bool CreateProcessW(string app, StringBuilder command, IntPtr pa, IntPtr ta,
            bool inherit, int flags, IntPtr env, string cwd, IntPtr startup, out ProcessInfo process);
        [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern bool DefineDosDeviceW(int flags, string deviceName, string targetPath);
        [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern uint QueryDosDeviceW(string deviceName, StringBuilder target, uint max);
        [DllImport(K, EntryPoint="QueryDosDeviceW", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern uint QueryDosDevicePtr(IntPtr deviceName, IntPtr target, uint max);

        private sealed class Job
        {
            public string id, rootDir, workDir, substDrive, containerName;
            public IntPtr jobHandle = IntPtr.Zero, process = IntPtr.Zero, sid = IntPtr.Zero;
            public IntPtr rawIn = IntPtr.Zero, rawOut = IntPtr.Zero, rawErr = IntPtr.Zero;
            public Stream stdinStream, stdoutStream, stderrStream;
            public readonly object stdinLock = new object();
            public long stdinBytes;
            public Thread outThread, errThread, waitThread;
            public Timer timer;
            public readonly object sync = new object();
            public int finished;
            public int timedOut;
            public long startedAt;
        }

        static readonly object outputSync = new object();
        static readonly object jobsSync = new object();
        static readonly Dictionary<string, Job> jobs = new Dictionary<string, Job>();
        static string baseDir = "";
        static string systemDir = "";
        static string systemRoot = "";

        public static void Run()
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            baseDir = Path.GetFullPath(Environment.GetEnvironmentVariable("AURORA_SANDBOX_BASE") ?? "");
            if (baseDir.Length == 0) throw new InvalidOperationException("Missing sandbox base");
            systemDir = Environment.SystemDirectory;
            systemRoot = Path.GetDirectoryName(systemDir);
            AppDomain.CurrentDomain.ProcessExit += delegate { try { StopAll(3000); } catch { } };
            SweepOrphanSubst();
            Emit(new Dictionary<string, object> { { "type", "ready" } });
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (line.Trim().Length == 0) continue;
                    var cmd = MiniJson.Parse(line) as Dictionary<string, object>;
                    if (cmd == null) continue;
                    string op = Str(cmd, "op");
                    if (op == "quit") break;
                    if (op == "status") { HandleStatus(cmd); continue; }
                    if (op == "stop") { HandleStop(cmd); continue; }
                    if (op == "write")
                    {
                        var writeCmd = cmd;
                        ThreadPool.QueueUserWorkItem(delegate { HandleWrite(writeCmd); });
                        continue;
                    }
                    if (op == "closeStdin") { HandleCloseStdin(cmd); continue; }
                    if (op == "start")
                    {
                        string startId = Str(cmd, "id");
                        try { HandleStart(cmd); }
                        catch (Exception ex)
                        {
                            int code = ex is Win32Exception ? ((Win32Exception)ex).NativeErrorCode : 0;
                            Emit(new Dictionary<string, object> {
                                { "type", "error" }, { "id", startId },
                                { "message", ex.Message }, { "code", code }
                            });
                        }
                    }
                }
            }
            finally
            {
                StopAll(2000);
            }
            Environment.Exit(0);
        }

        static void HandleStop(Dictionary<string, object> cmd)
        {
            string id = Str(cmd, "id");
            Job j;
            lock (jobsSync) { if (!jobs.TryGetValue(id, out j)) return; }
            StopJob(j);
        }

        static void HandleStatus(Dictionary<string, object> cmd)
        {
            string queryId = Str(cmd, "queryId");
            string id = Str(cmd, "id");
            Job j;
            bool found = false;
            lock (jobsSync) { found = jobs.TryGetValue(id, out j); }
            if (!found || j == null)
            {
                Emit(new Dictionary<string, object> { { "type", "status" }, { "queryId", queryId }, { "found", false }, { "running", false } });
                return;
            }
            uint code = 0;
            bool running = false;
            lock (j.sync)
            {
                if (j.process != IntPtr.Zero && WaitForSingleObject(j.process, 0) == 258)
                    running = GetExitCodeProcess(j.process, out code) && true;
                else if (j.process != IntPtr.Zero)
                    GetExitCodeProcess(j.process, out code);
            }
            uint active = 0;
            lock (j.sync)
            {
                Accounting counts;
                if (j.jobHandle != IntPtr.Zero && QueryInformationJobObject(j.jobHandle, 1, out counts, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                    active = counts.active;
            }
            Emit(new Dictionary<string, object> {
                { "type", "status" }, { "queryId", queryId }, { "found", true },
                { "running", running }, { "code", (long)(running ? 0 : code) }, { "active", (long)active },
                { "stdinBytes", j.stdinBytes }
            });
        }

        static void CloseStdinHandle(Job j)
        {
            lock (j.stdinLock)
            {
                if (j.stdinStream != null) { try { j.stdinStream.Dispose(); } catch { } j.stdinStream = null; }
                j.rawIn = IntPtr.Zero;
            }
        }

        static void HandleWrite(Dictionary<string, object> cmd)
        {
            string requestId = Str(cmd, "requestId");
            string id = Str(cmd, "id");
            Job j;
            lock (jobsSync) { if (!jobs.TryGetValue(id, out j)) j = null; }
            if (j == null || j.finished != 0)
            {
                Emit(new Dictionary<string, object> {
                    { "type", "written" }, { "requestId", requestId }, { "id", id },
                    { "ok", false }, { "bytes", (long)0 }, { "error", "process-exited" }
                });
                return;
            }
            byte[] data;
            try { data = Convert.FromBase64String(Str(cmd, "data")); }
            catch
            {
                Emit(new Dictionary<string, object> {
                    { "type", "written" }, { "requestId", requestId }, { "id", id },
                    { "ok", false }, { "bytes", (long)0 }, { "error", "invalid-base64" }
                });
                return;
            }
            if (data.Length == 0 || data.Length > 16384)
            {
                Emit(new Dictionary<string, object> {
                    { "type", "written" }, { "requestId", requestId }, { "id", id },
                    { "ok", false }, { "bytes", (long)0 }, { "error", "invalid-size" }
                });
                return;
            }
            try
            {
                lock (j.stdinLock)
                {
                    if (j.stdinStream == null || j.finished != 0) throw new IOException("stdin closed");
                    j.stdinStream.Write(data, 0, data.Length);
                    j.stdinStream.Flush();
                    j.stdinBytes += data.Length;
                }
                Emit(new Dictionary<string, object> {
                    { "type", "written" }, { "requestId", requestId }, { "id", id },
                    { "ok", true }, { "bytes", (long)data.Length }, { "stdinBytes", j.stdinBytes }
                });
            }
            catch (Exception ex)
            {
                Emit(new Dictionary<string, object> {
                    { "type", "written" }, { "requestId", requestId }, { "id", id },
                    { "ok", false }, { "bytes", (long)0 }, { "error", ex.Message }
                });
            }
        }

        static void HandleCloseStdin(Dictionary<string, object> cmd)
        {
            string requestId = Str(cmd, "requestId");
            string id = Str(cmd, "id");
            Job j;
            lock (jobsSync) { if (!jobs.TryGetValue(id, out j)) j = null; }
            if (j != null) CloseStdinHandle(j);
            Emit(new Dictionary<string, object> {
                { "type", "written" }, { "requestId", requestId }, { "id", id },
                { "ok", true }, { "bytes", (long)0 }, { "closed", true }
            });
        }

        static void StopJob(Job j)
        {
            lock (j.sync)
            {
                if (j.jobHandle != IntPtr.Zero) TerminateJobObject(j.jobHandle, 1);
            }
        }

        static void StopAll(int timeoutMs)
        {
            Job[] snapshot;
            lock (jobsSync)
            {
                var list = new List<Job>(jobs.Values);
                snapshot = list.ToArray();
            }
            foreach (Job j in snapshot) StopJob(j);
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                lock (jobsSync) { if (jobs.Count == 0) return; }
                Thread.Sleep(25);
            }
        }

        static void HandleStart(Dictionary<string, object> cmd)
        {
            string id = Str(cmd, "id");
            if (string.IsNullOrEmpty(id) || id.Length > 80) throw new InvalidOperationException("Invalid job id");
            lock (jobsSync) { if (jobs.ContainsKey(id)) throw new InvalidOperationException("Duplicate job id"); }
            string rootDir = Path.GetFullPath(Str(cmd, "rootDir"));
            string basePrefix = baseDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            if (!rootDir.StartsWith(basePrefix, StringComparison.OrdinalIgnoreCase))
                throw new UnauthorizedAccessException("rootDir outside sandbox base");
            string workDir = Path.Combine(rootDir, "work");
            string scratchDir = Path.Combine(rootDir, "scratch");
            if (!Directory.Exists(workDir) || !Directory.Exists(scratchDir))
                throw new DirectoryNotFoundException("Missing work or scratch directory");

            var argsList = new List<string>();
            object rawArgs;
            if (cmd.TryGetValue("args", out rawArgs) && rawArgs is IEnumerable)
                foreach (object item in (IEnumerable)rawArgs) argsList.Add(Convert.ToString(item, CultureInfo.InvariantCulture));

            string cwdHost = cmd.ContainsKey("cwd") && cmd["cwd"] != null ? Str(cmd, "cwd") : workDir;
            string cwdFull = Path.GetFullPath(cwdHost);
            string rootPrefix = rootDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            if (!cwdFull.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
                throw new UnauthorizedAccessException("cwd outside rootDir");

            int timeoutMs = Int(cmd, "timeoutMs", 0);
            var j = new Job { id = id, rootDir = rootDir, workDir = workDir, startedAt = Environment.TickCount };
            IntPtr list = IntPtr.Zero, env = IntPtr.Zero, block = IntPtr.Zero;
            bool attrInit = false;
            ProcessInfo pi = new ProcessInfo();
            IntPtr hInRead = IntPtr.Zero, hInWrite = IntPtr.Zero, hOutRead = IntPtr.Zero,
                hOutWrite = IntPtr.Zero, hErrRead = IntPtr.Zero, hErrWrite = IntPtr.Zero;

            try
            {
                j.substDrive = CreateSubst(rootDir);
                string cwdChild = j.substDrive + cwdFull.Substring(rootDir.Length);
                string tempChild = Path.Combine(j.substDrive + (char)92, "scratch");
                string exeToken = Str(cmd, "exe");
                string exePath;
                if (exeToken == "node") exePath = Path.Combine(j.substDrive + (char)92, "toolchain", "node", "node.exe");
                else if (exeToken == "cmd") exePath = Path.Combine(systemDir, "cmd.exe");
                else if (exeToken == "powershell")
                    exePath = Path.Combine(systemDir, "WindowsPowerShell", "v1.0", "powershell.exe");
                else throw new UnauthorizedAccessException("Executable token not allowed");
                if (!File.Exists(exePath)) throw new FileNotFoundException("Executable not found", exePath);
                string commandLine = "\\"" + exePath + "\\"";
                foreach (string arg in argsList) commandLine += " " + QuoteArg(arg);
                string toolchainDir = Path.Combine(rootDir, "toolchain");
                string toolchainNodeDir = Directory.Exists(toolchainDir)
                    ? Path.Combine(j.substDrive + (char)92, "toolchain", "node") : systemDir;

                block = Marshal.AllocHGlobal(320);
                Marshal.Copy(new byte[320], 0, block, 320);
                j.jobHandle = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
                if (j.jobHandle == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
                Marshal.WriteInt32(block + 128, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                if (!SetInformationJobObject(j.jobHandle, 9, block + 112, 144))
                    throw new Win32Exception(Marshal.GetLastWin32Error());

                string containerName = "Aurora.Sbx." + Guid.NewGuid().ToString("N");
                j.containerName = containerName;
                int hr = CreateAppContainerProfile(containerName, containerName, containerName, IntPtr.Zero, 0, out j.sid);
                if (hr != 0 || j.sid == IntPtr.Zero)
                    throw new Win32Exception(hr == 0 ? -1 : hr);
                var containerSid = new SecurityIdentifier(j.sid);
                GrantRootMetadata(rootDir, containerSid);
                GrantTree(workDir, containerSid, FileSystemRights.Modify | FileSystemRights.Synchronize);
                GrantTree(scratchDir, containerSid, FileSystemRights.Modify | FileSystemRights.Synchronize);
                if (Directory.Exists(toolchainDir))
                    GrantTree(toolchainDir, containerSid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);

                if (!CreatePipe(out hInRead, out hInWrite, IntPtr.Zero, 0) ||
                    !CreatePipe(out hOutRead, out hOutWrite, IntPtr.Zero, 0) ||
                    !CreatePipe(out hErrRead, out hErrWrite, IntPtr.Zero, 0))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                SetHandleInformation(hInRead, 1, 1);
                SetHandleInformation(hOutWrite, 1, 1);
                SetHandleInformation(hErrWrite, 1, 1);

                IntPtr bytes = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref bytes);
                if (bytes == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
                list = Marshal.AllocHGlobal(bytes);
                if (!InitializeProcThreadAttributeList(list, 3, 0, ref bytes))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                attrInit = true;

                Marshal.WriteIntPtr(block + 256, j.jobHandle);
                if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000d), block + 256, new IntPtr(8), IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                Marshal.StructureToPtr(new Capabilities { sid = j.sid }, block + 264, false);
                if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x20009), block + 264, new IntPtr(24), IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                Marshal.WriteIntPtr(block + 288, hInRead);
                Marshal.WriteIntPtr(block + 296, hOutWrite);
                Marshal.WriteIntPtr(block + 304, hErrWrite);
                if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), block + 288, new IntPtr(24), IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());

                Marshal.WriteInt32(block, 112);
                Marshal.WriteIntPtr(block + 104, list);
                Marshal.WriteInt32(block + 60, 0x100); // STARTF_USESTDHANDLES
                Marshal.WriteIntPtr(block + 80, hInRead);
                Marshal.WriteIntPtr(block + 88, hOutWrite);
                Marshal.WriteIntPtr(block + 96, hErrWrite);

                env = BuildEnvironment(cmd, tempChild, systemRoot, systemDir, toolchainNodeDir);
                var sbCommand = new StringBuilder(commandLine);
                bool ok = CreateProcessW(exePath, sbCommand, IntPtr.Zero, IntPtr.Zero, true,
                    0x08080400, env, cwdChild, block, out pi);
                if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());

                // 子进程句柄在 broker 内立即关闭（写端只有子树持有），stdin 写端立即关闭 = EOF。
                CloseAndZero(ref hInRead);
                j.rawIn = hInWrite; hInWrite = IntPtr.Zero;
                CloseAndZero(ref hOutWrite);
                CloseAndZero(ref hErrWrite);
                CloseHandle(pi.thread);

                j.process = pi.process;
                j.stdinStream = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(j.rawIn, true), FileAccess.Write, 16384, false);
                j.rawOut = hOutRead; hOutRead = IntPtr.Zero;
                j.rawErr = hErrRead; hErrRead = IntPtr.Zero;
                j.stdoutStream = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(j.rawOut, true), FileAccess.Read, 16384, false);
                j.stderrStream = new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(j.rawErr, true), FileAccess.Read, 16384, false);

                lock (jobsSync) { jobs[id] = j; }
                j.outThread = new Thread(delegate() { Pump(j, j.stdoutStream, "stdout"); });
                j.errThread = new Thread(delegate() { Pump(j, j.stderrStream, "stderr"); });
                j.outThread.IsBackground = true;
                j.errThread.IsBackground = true;
                j.outThread.Start();
                j.errThread.Start();

                if (timeoutMs > 0)
                {
                    j.timer = new Timer(delegate(object state) {
                        var target = (Job)state;
                        if (Interlocked.CompareExchange(ref target.timedOut, 1, 0) == 0)
                            StopJob(target);
                    }, j, Timeout.Infinite, Timeout.Infinite);
                    j.timer.Change(timeoutMs, Timeout.Infinite);
                }

                j.waitThread = new Thread(delegate() { WaitAndFinish(j, pi.pid); });
                j.waitThread.IsBackground = true;
                j.waitThread.Start();
                Emit(new Dictionary<string, object> {
                    { "type", "started" }, { "id", id }, { "pid", (long)pi.pid }
                });
            }
            catch
            {
                CloseStdinHandle(j);
                CloseAndZero(ref hInRead); CloseAndZero(ref hInWrite);
                CloseAndZero(ref hOutRead); CloseAndZero(ref hOutWrite);
                CloseAndZero(ref hErrRead); CloseAndZero(ref hErrWrite);
                if (pi.process != IntPtr.Zero) CloseHandle(pi.process);
                if (pi.thread != IntPtr.Zero) CloseHandle(pi.thread);
                if (j.jobHandle != IntPtr.Zero) { CloseHandle(j.jobHandle); j.jobHandle = IntPtr.Zero; }
                if (j.sid != IntPtr.Zero) { FreeSid(j.sid); j.sid = IntPtr.Zero; }
                if (j.containerName != null) { DeleteAppContainerProfile(j.containerName); j.containerName = null; }
                if (j.substDrive != null) { DefineDosDeviceW(0xA, j.substDrive, rootDir); j.substDrive = null; }
                throw;
            }
            finally
            {
                if (attrInit) DeleteProcThreadAttributeList(list);
                if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
                if (env != IntPtr.Zero) Marshal.FreeHGlobal(env);
                if (block != IntPtr.Zero) Marshal.FreeHGlobal(block);
            }
        }

        static void WaitAndFinish(Job j, uint pid)
        {
            WaitForSingleObject(j.process, 0xFFFFFFFF);
            uint exitCode = 0;
            GetExitCodeProcess(j.process, out exitCode);
            uint active = 1;
            IntPtr jobHandle;
            lock (j.sync) { jobHandle = j.jobHandle; }
            if (jobHandle != IntPtr.Zero)
            {
                Accounting counts;
                if (QueryInformationJobObject(jobHandle, 1, out counts, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                {
                    active = counts.active;
                    if (active > 0)
                    {
                        TerminateJobObject(jobHandle, exitCode);
                        var sw = Stopwatch.StartNew();
                        while (active > 0 && sw.ElapsedMilliseconds < 5000)
                        {
                            Thread.Sleep(25);
                            if (QueryInformationJobObject(jobHandle, 1, out counts, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                                active = counts.active;
                            else active = 0;
                        }
                    }
                }
            }
            // 子树退出后写端已全部关闭，读取线程到 EOF 即收尾；先 join 再发 exit 保证不丢尾部输出。
            CloseStdinHandle(j);
            if (j.outThread != null) j.outThread.Join(3000);
            if (j.errThread != null) j.errThread.Join(3000);
            try { if (j.stdoutStream != null) j.stdoutStream.Dispose(); } catch { }
            try { if (j.stderrStream != null) j.stderrStream.Dispose(); } catch { }
            lock (j.sync)
            {
                if (j.timer != null) j.timer.Dispose();
                if (j.jobHandle != IntPtr.Zero) { CloseHandle(j.jobHandle); j.jobHandle = IntPtr.Zero; }
            }
            CloseHandle(j.process);
            if (j.sid != IntPtr.Zero) { FreeSid(j.sid); j.sid = IntPtr.Zero; }
            if (j.containerName != null) { DeleteAppContainerProfile(j.containerName); j.containerName = null; }
            if (j.substDrive != null) { DefineDosDeviceW(0xA, j.substDrive, j.rootDir); j.substDrive = null; }
            Interlocked.Exchange(ref j.finished, 1);
            lock (jobsSync) { jobs.Remove(j.id); }
            Emit(new Dictionary<string, object> {
                { "type", "exit" }, { "id", j.id }, { "code", (long)exitCode },
                { "active", (long)active }, { "pid", (long)pid },
                { "timedOut", j.timedOut != 0 },
                { "durationMs", (long)(Environment.TickCount - j.startedAt) }
            });
        }

        static void Pump(Job j, Stream stream, string channel)
        {
            var buffer = new byte[16384];
            try
            {
                while (true)
                {
                    int n = stream.Read(buffer, 0, buffer.Length);
                    if (n <= 0) break;
                    Emit(new Dictionary<string, object> {
                        { "type", channel }, { "id", j.id },
                        { "data", Convert.ToBase64String(buffer, 0, n) }
                    });
                }
            }
            catch { }
        }

        static string CreateSubst(string target)
        {
            SweepOrphanSubst();
            string[] letters = { "S", "T", "U", "V", "W", "X", "Y", "Z", "Q", "P", "O", "N", "M", "L", "K", "J", "I", "H" };
            foreach (string letter in letters)
            {
                string name = letter + ":";
                if (QueryDosDeviceW(name, new StringBuilder(256), 256) != 0) continue;
                if (DefineDosDeviceW(0x8, name, target)) return name;
            }
            throw new InvalidOperationException("No free subst drive letter");
        }

        // 只清理目标恰好位于本实例 baseDir\\runs\\ 下的 subst 映射；绝不触碰用户或其它进程的映射。
        static void SweepOrphanSubst()
        {
            IntPtr names = Marshal.AllocHGlobal(65536);
            try
            {
                uint len = QueryDosDevicePtr(IntPtr.Zero, names, 32768);
                if (len == 0) return;
                int pos = 0;
                while (pos < 32768)
                {
                    string name = Marshal.PtrToStringUni(IntPtr.Add(names, pos * 2));
                    if (string.IsNullOrEmpty(name)) break;
                    pos += name.Length + 1;
                    if (name.Length != 2 || name[1] != ':') continue;
                    string drive = name + (char)92;
                    var buf = new StringBuilder(1024);
                    if (QueryDosDeviceW(drive, buf, 1024) == 0) continue;
                    string target = buf.ToString();
                    string prefix = baseDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar + "runs" + Path.DirectorySeparatorChar;
                    if (target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                        DefineDosDeviceW(0xA, name, target);
                }
            }
            catch { }
            finally { Marshal.FreeHGlobal(names); }
        }

        static string QuoteArg(string value)
        {
            if (value.Length == 0) return "\\"\\"";
            bool needsQuotes = value.IndexOf(' ') >= 0 || value.IndexOf('\\t') >= 0 || value.IndexOf('"') >= 0;
            if (!needsQuotes) return value;
            var sb = new StringBuilder("\\"");
            int slashes = 0;
            foreach (char c in value)
            {
                if (c == '\\\\') { slashes++; continue; }
                if (c == '"')
                {
                    for (int i = 0; i < slashes * 2 + 1; i++) sb.Append('\\\\');
                    sb.Append('"');
                }
                else
                {
                    for (int i = 0; i < slashes; i++) sb.Append('\\\\');
                    sb.Append(c);
                }
                slashes = 0;
            }
            for (int i = 0; i < slashes * 2; i++) sb.Append('\\\\');
            sb.Append('"');
            return sb.ToString();
        }

        static IntPtr BuildEnvironment(Dictionary<string, object> cmd, string temp, string sysRoot, string sysDir, string nodeDir)
        {
            var vars = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                { "APPDATA", temp }, { "CI", "true" }, { "ComSpec", Path.Combine(sysDir, "cmd.exe") },
                { "LOCALAPPDATA", temp }, { "PATH", nodeDir + ";" + sysDir },
                { "PATHEXT", ".COM;.EXE;.BAT;.CMD" }, { "PNPM_HOME", temp },
                { "SystemRoot", sysRoot }, { "TEMP", temp }, { "TMP", temp }, { "USERPROFILE", temp }
            };
            object rawEnv;
            if (cmd.TryGetValue("env", out rawEnv) && rawEnv is Dictionary<string, object>)
            {
                foreach (var pair in (Dictionary<string, object>)rawEnv)
                {
                    if (pair.Key.IndexOf("secret", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        pair.Key.IndexOf("token", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        pair.Key.IndexOf("password", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        pair.Key.IndexOf("credential", StringComparison.OrdinalIgnoreCase) >= 0)
                        throw new UnauthorizedAccessException("Sensitive env name rejected");
                    vars[pair.Key] = Convert.ToString(pair.Value, CultureInfo.InvariantCulture);
                }
            }
            var keys = new List<string>(vars.Keys);
            keys.Sort(StringComparer.OrdinalIgnoreCase);
            var sb = new StringBuilder();
            foreach (string key in keys) sb.Append(key).Append('=').Append(vars[key]).Append('\\0');
            byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString() + "\\0");
            IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, ptr, bytes.Length);
            return ptr;
        }

        static void GrantRootMetadata(string path, SecurityIdentifier sid)
        {
            var dir = new DirectoryInfo(path);
            var security = dir.GetAccessControl();
            security.AddAccessRule(new FileSystemAccessRule(sid,
                FileSystemRights.ReadAttributes | FileSystemRights.Traverse | FileSystemRights.Synchronize,
                InheritanceFlags.None, PropagationFlags.None, AccessControlType.Allow));
            dir.SetAccessControl(security);
        }

        static void GrantTree(string path, SecurityIdentifier sid, FileSystemRights rights)
        {
            if (!Directory.Exists(path)) return;
            foreach (string dirPath in Directory.GetDirectories(path, "*", SearchOption.AllDirectories))
                GrantOneDir(dirPath, sid, rights);
            GrantOneDir(path, sid, rights);
        }

        static void GrantOneDir(string path, SecurityIdentifier sid, FileSystemRights rights)
        {
            var dir = new DirectoryInfo(path);
            var security = dir.GetAccessControl();
            security.AddAccessRule(new FileSystemAccessRule(sid, rights,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
            dir.SetAccessControl(security);
            foreach (string file in Directory.GetFiles(path))
            {
                var info = new FileInfo(file);
                var fs = info.GetAccessControl();
                fs.AddAccessRule(new FileSystemAccessRule(sid, rights, AccessControlType.Allow));
                info.SetAccessControl(fs);
            }
        }

        static void CloseAndZero(ref IntPtr handle)
        {
            if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; }
        }

        static void Emit(Dictionary<string, object> obj)
        {
            string text = MiniJson.Serialize(obj);
            lock (outputSync)
            {
                try { Console.Out.Write(text + "\\n"); Console.Out.Flush(); }
                catch { }
            }
        }

        static string Str(Dictionary<string, object> d, string key)
        {
            object value;
            return d.TryGetValue(key, out value) && value != null
                ? Convert.ToString(value, CultureInfo.InvariantCulture) : "";
        }

        static int Int(Dictionary<string, object> d, string key, int fallback)
        {
            object value;
            if (!d.TryGetValue(key, out value) || value == null) return fallback;
            return Convert.ToInt32(value, CultureInfo.InvariantCulture);
        }
    }
}
`
