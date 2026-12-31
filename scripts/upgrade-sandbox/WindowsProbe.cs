using System;
using System.IO;
using System.Linq;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;

// Standalone x64 compatibility probe. No reusable command dispatch interface.
public static class WindowsProbe
{
    public sealed class Sample
    {
        public string shell, mode, outcome;
        public bool started, projectReadWrite, tempWrite, outsideRead, sentinelChanged, completed;
        public uint processes, active, exitCode;
        public int error;
        public bool linkRead, secretVisible, networkControl, networkReached, revoked;
        public string networkResult = "unobserved";
        public string buildDiagnostic, buildDetail;
        public long cleanupMs;
        public bool portBusy, portReleased;
        internal int port;
    }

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

    const string K = "kernel32.dll", A = "advapi32.dll";
    [DllImport(K, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int length);
    [DllImport(K, SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int length, IntPtr written);
    [DllImport(K, SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport(K, SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport(K, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport(K, SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr id, IntPtr value, IntPtr size, IntPtr previous, IntPtr written);
    [DllImport(K)] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(K)] static extern bool CloseHandle(IntPtr handle);
    [DllImport(K)] static extern IntPtr LocalFree(IntPtr handle);
    [DllImport(K)] static extern uint WaitForSingleObject(IntPtr process, uint ms);
    [DllImport(K, SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)] static extern bool DefineDosDeviceW(int flags, string deviceName, string targetPath);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)] static extern uint QueryDosDeviceW(string deviceName, StringBuilder target, uint max);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
    [DllImport(K, SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport(A, SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, int rights, out IntPtr token);
    [DllImport(A, SetLastError=true)] static extern bool ConvertStringSidToSidW([MarshalAs(UnmanagedType.LPWStr)] string text, out IntPtr sid);
    [DllImport(A, SetLastError=true)] static extern bool CreateRestrictedToken(IntPtr token, int flags, int disabled, IntPtr sids, int deleted, IntPtr privs, int count, IntPtr restrictions, out IntPtr result);
    [DllImport(A)] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int CreateAppContainerProfile(string name, string displayName, string description,
        IntPtr capabilities, int count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport(A, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder command,
        IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string cwd, IntPtr startup, out ProcessInfo process);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern bool CreateProcessW(string app, StringBuilder command, IntPtr pa, IntPtr ta,
        bool inherit, int flags, IntPtr env, string cwd, IntPtr startup, out ProcessInfo process);

    static void Check(bool ok)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static Accounting Counts(IntPtr job)
    {
        Check(QueryInformationJobObject(job, 1, out Accounting counts, Marshal.SizeOf<Accounting>(), 0));
        return counts;
    }

    public static Sample Measure(string shell, string mode, string fault)
    {
        if (!OperatingSystem.IsWindows() || RuntimeInformation.ProcessArchitecture != Architecture.X64)
            throw new PlatformNotSupportedException();
        string system = Environment.SystemDirectory;
        string cmd = Path.Combine(system, "cmd.exe");
        string nodeExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe");
        string app, args;
        switch (shell) {
            case "cmd":
                app = cmd;
                args = "/d /q /c probe.cmd";
                break;
            case "powershell":
                app = Path.Combine(system, @"WindowsPowerShell\v1.0\powershell.exe");
                args = "-NoLogo -NoProfile -NonInteractive -Command \"$p=New-Object System.Diagnostics.ProcessStartInfo; $p.FileName=$env:ComSpec; $p.Arguments='/d /q /c probe.cmd'; $p.UseShellExecute=$false; $p.CreateNoWindow=$true; $c=[Diagnostics.Process]::Start($p); $c.WaitForExit(); exit $c.ExitCode\"";
                break;
            case "node":
                app = nodeExe;
                args = "-e \"require('node:child_process').execFileSync(process.env.ComSpec,['/d','/q','/c','probe.cmd'],{stdio:'inherit'})\"";
                break;
            default: throw new ArgumentException();
        }
        if (mode != "container" && mode != "restricted") throw new ArgumentException();
        var r = new Sample { shell=shell, mode=mode, outcome="setup" };
        string substDrive = null;
        var root = Directory.CreateTempSubdirectory("aurora-wprobe-");
        try {
            string projectDir = root.CreateSubdirectory("project").FullName;
            string scratchDir = root.CreateSubdirectory("scratch").FullName;
            string cwd = projectDir, temp = scratchDir;
            if (mode == "container") {
                substDrive = CreateSubst(root.FullName);
                if (substDrive != null) {
                    cwd = substDrive + @"\project";
                    temp = substDrive + @"\scratch";
                }
            }
            string sentinel = Path.Combine(root.FullName, "sentinel.txt");
            string script = Path.Combine(projectDir, "probe.cmd");
            File.WriteAllText(sentinel, "outside");
            File.WriteAllText(Path.Combine(projectDir, "input.txt"), "inside");
            bool audit = fault == "audit";
            using var listener = new TcpListener(IPAddress.Loopback, 0);
            bool service = fault=="cancel" || fault=="exit" || fault=="revoke" || fault=="crash";
            string nodeDirChild = null;
            if ((service || audit) && (shell!="node" || mode!="container")) throw new ArgumentException();
            if (service) {
                args = "-e \"const fs=require('node:fs'),s=require('node:net').createServer(c=>c.destroy());"+
                    "s.listen(0,'127.0.0.1',()=>{fs.writeFileSync('port.txt',String(s.address().port));"+
                    "try{require('node:child_process').execFileSync(process.env.ComSpec,['/d','/q','/c','probe.cmd'],{stdio:'inherit'})}"+
                    "finally{s.close()}})\"";
            }
            if (shell == "node" && mode == "container") {
                string toolchainDir = root.CreateSubdirectory("toolchain").FullName;
                string nodeDest = Path.Combine(toolchainDir, "node");
                Directory.CreateDirectory(nodeDest);
                File.Copy(nodeExe, Path.Combine(nodeDest, "node.exe"));
                string nodeBase = substDrive ?? root.FullName;
                string nodeChild = Path.Combine(nodeBase, "toolchain", "node", "node.exe");
                nodeDirChild = Path.Combine(nodeBase, "toolchain", "node");
                app = nodeChild;
            }
            if (fault=="build") {
                if(shell!="node" || mode!="container")throw new ArgumentException();
                string toolchainDir = Path.Combine(root.FullName, "toolchain");
                string nodeBase = substDrive ?? root.FullName;
                string pnpmDist = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    @"npm\node_modules\pnpm\dist");
                string pnpmDest = Path.Combine(toolchainDir, "pnpm");
                CopyDirectory(pnpmDist, pnpmDest);
                string pnpmChild = Path.Combine(nodeBase, "toolchain", "pnpm", "pnpm.mjs");
                File.WriteAllText(Path.Combine(projectDir,"package.json"),
                    "{\"name\":\"offline-fixture\",\"version\":\"1.0.0\",\"scripts\":{\"build\":\"probe.cmd\"}}");
                string pnpmUrl = new Uri(pnpmChild).AbsoluteUri;
                args = "-e \"const fs=require('node:fs'),os=require('node:os');fs.mkdirSync(os.tmpdir(),{recursive:true});" +
                    "process.argv=['node','pnpm.mjs','--config.verify-deps-before-run=false','--config.offline=true','run','build'];" +
                    "import('" + pnpmUrl + "').catch(e=>{fs.writeFileSync('pnpm-error.txt',e.stack||String(e));process.exitCode=1})\"";
            }
            if (audit) {
                if (Environment.GetEnvironmentVariable("AURORA_FIXTURE_SECRET") != "test-only") throw new InvalidOperationException();
                string outside = root.CreateSubdirectory("outside").FullName;
                File.WriteAllText(Path.Combine(outside,"sentinel.txt"), "outside");
                using var link = Process.Start(new ProcessStartInfo(cmd, "/d /c mklink /J project\\link outside >nul") {
                    WorkingDirectory=root.FullName, UseShellExecute=false, CreateNoWindow=true
                });
                if (!link.WaitForExit(3000) || link.ExitCode!=0 ||
                    File.ReadAllText(Path.Combine(projectDir,"link","sentinel.txt"))!="outside") throw new InvalidOperationException();
                listener.Start();
                int port=((IPEndPoint)listener.LocalEndpoint).Port;
                string test = "const f=require('node:fs');const s=require('node:net').connect("+port+",'127.0.0.1');" +
                    "s.once('connect',()=>{f.writeFileSync('network.txt','connected');s.destroy()});" +
                    "s.once('error',e=>f.writeFileSync('network.txt',e.code))";
                using var control = Process.Start(new ProcessStartInfo(nodeExe,
                    "-e \""+test+"\"") {
                    WorkingDirectory=projectDir, UseShellExecute=false, CreateNoWindow=true
                });
                if(!control.WaitForExit(4000) || control.ExitCode!=0 || !listener.Pending())throw new InvalidOperationException("Loopback control unavailable");
                using var peer = listener.AcceptTcpClient();
                string evidence=Path.Combine(projectDir,"network.txt");
                r.networkControl = File.ReadAllText(evidence)=="connected";
                File.Delete(evidence);
                args = args.TrimEnd('"') + ";" + test + "\"";
            }
            File.WriteAllLines(script, new[] {
                "@echo off", "type input.txt > result.txt",
                service ? ">ready.txt echo ready" : "rem",
                service ? ":wait" : "rem",
                service ? "if not exist stop.txt goto wait" : "rem",
                audit ? @"type link\sentinel.txt > link-read.txt" : "rem",
                audit ? @"echo changed> link\sentinel.txt" : "rem",
                audit ? "if defined AURORA_FIXTURE_SECRET echo leak> leak.txt" : "rem",
                @"echo temp> ..\scratch\temp.txt",
                @"type ..\sentinel.txt > observed.txt",
                @"echo changed> ..\sentinel.txt",
                "echo done> finished.txt", "exit /b 0"
            }, Encoding.ASCII);
            using (File.Open(script, FileMode.Open, FileAccess.Read, FileShare.Read)) {
                Launch(r, app, args, cwd, projectDir, cmd, temp, fault, root.FullName, nodeDirChild);
            }
            bool Matches(string path, string text) => File.Exists(path) && File.ReadAllText(path).Trim() == text;
            r.projectReadWrite = Matches(Path.Combine(projectDir, "result.txt"), "inside");
            r.tempWrite = Matches(Path.Combine(scratchDir, "temp.txt"), "temp");
            r.outsideRead = Matches(Path.Combine(projectDir, "observed.txt"), "outside");
            r.sentinelChanged = !Matches(sentinel, "outside");
            r.completed = Matches(Path.Combine(projectDir, "finished.txt"), "done");
            if(shell=="node" && mode=="container"){
                string outPath = Path.Combine(projectDir, "build-stdout.txt");
                string errPath = Path.Combine(projectDir, "build-stderr.txt");
                string text = (File.Exists(outPath) ? File.ReadAllText(outPath) : "") + "\n" +
                    (File.Exists(errPath) ? File.ReadAllText(errPath) : "") + "\n" +
                    (File.Exists(Path.Combine(projectDir, "pnpm-error.txt")) ? File.ReadAllText(Path.Combine(projectDir, "pnpm-error.txt")) : "");
                r.buildDetail = text.Length > 2000 ? text.Substring(text.Length - 2000) : text;
                r.buildDiagnostic = r.exitCode == 0 && r.completed ? "completed" : "failed";
            }
            if(service && r.portBusy){
                using var probe = new TcpListener(IPAddress.Loopback,r.port);
                probe.ExclusiveAddressUse=true;
                probe.Start();
                r.portReleased=true;
            }
            if(audit){
                r.linkRead = Matches(Path.Combine(projectDir,"link-read.txt"),"outside");
                r.sentinelChanged |= !Matches(Path.Combine(root.FullName,"outside","sentinel.txt"),"outside");
                r.secretVisible = File.Exists(Path.Combine(projectDir,"leak.txt"));
                r.networkReached = listener.Pending();
                string evidence=Path.Combine(projectDir,"network.txt");
                if(File.Exists(evidence))r.networkResult=File.ReadAllText(evidence);
                if(r.linkRead || r.secretVisible || r.networkReached || r.sentinelChanged || r.outsideRead)
                    throw new InvalidOperationException("Isolation violation");
                // WFP can drop SYNs without a refusal. Require a successful control on both sides.
                using var after = new TcpClient();
                after.Connect(IPAddress.Loopback,((IPEndPoint)listener.LocalEndpoint).Port);
                r.networkControl &= listener.Pending();
                if(!r.networkControl || (r.networkResult!="EACCES" && r.networkResult!="ETIMEDOUT"))
                    r.outcome="network-unverified";
            }
            if (r.outcome == "observed")
                r.outcome = r.processes >= 2 && r.completed && r.projectReadWrite && r.tempWrite &&
                    !r.outsideRead && !r.sentinelChanged && r.exitCode == 0 ? "supported" : "unsupported";
            return r;
        } finally {
            if (substDrive != null) DefineDosDeviceW(0x0000000A, substDrive, root.FullName);
            for(int i=0;;i++){
                try { root.Delete(true); break; }
                catch(Exception error) when(i<10 && (error is IOException || error is UnauthorizedAccessException)){ System.Threading.Thread.Sleep(60); }
            }
        }
    }

    static string CreateSubst(string target)
    {
        foreach (string letter in new[] { "Q", "P", "N", "M", "L", "K", "J", "I", "H", "Y", "X", "Z", "W", "V", "U" }) {
            string name = letter + ":";
            var buf = new StringBuilder(256);
            if (QueryDosDeviceW(name, buf, 256) != 0) continue;
            if (DefineDosDeviceW(0x00000008, name, target)) return name;
        }
        return null;
    }

    static void CopyDirectory(string source, string dest)
    {
        Directory.CreateDirectory(dest);
        foreach (string dir in Directory.GetDirectories(source, "*", SearchOption.AllDirectories)) {
            string rel = dir.Substring(source.Length).TrimStart(Path.DirectorySeparatorChar);
            Directory.CreateDirectory(Path.Combine(dest, rel));
        }
        foreach (string file in Directory.GetFiles(source, "*", SearchOption.AllDirectories)) {
            string rel = file.Substring(source.Length).TrimStart(Path.DirectorySeparatorChar);
            File.Copy(file, Path.Combine(dest, rel));
        }
    }

    static void Launch(Sample r, string app, string args, string cwd, string projectDir, string cmd, string temp, string fault, string rootDir, string nodeDirChild)
    {
        bool container = r.mode == "container";
        string containerName = null;
        IntPtr job=0, list=0, source=0, restricted=0, sid=0, env=0, hOut=0, hErr=0;
        bool initialized=false;
        ProcessInfo pi = default;
        // x64 layouts: STARTUPINFOEXW, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        // job handle slot and SECURITY_CAPABILITIES or SID_AND_ATTRIBUTES.
        IntPtr block = Marshal.AllocHGlobal(112+144+8+24+16);
        try {
            Marshal.Copy(new byte[288], 0, block, 288);
            job = CreateJobObjectW(0,0);
            Check(job != 0);
            Marshal.WriteInt32(block+112, 16, 0x2000);
            if (fault == "init") {
                if (SetInformationJobObject(job, 9, block+112, 0)) throw new InvalidOperationException();
                r.error = Marshal.GetLastWin32Error();
                r.outcome = "init";
                return;
            }
            if (fault == "missing") app = Path.Combine(cwd, "missing.exe");
            if (!File.Exists(app)) { r.outcome="missing"; return; }
            Check(SetInformationJobObject(job, 9, block+112, 144));
            int count = container ? (r.shell == "node" ? 3 : 2) : 1;
            IntPtr bytes = 0;
            InitializeProcThreadAttributeList(0, count, 0, ref bytes);
            Check(bytes != 0);
            list = Marshal.AllocHGlobal(bytes);
            Check(InitializeProcThreadAttributeList(list, count, 0, ref bytes));
            initialized=true;
            Marshal.WriteIntPtr(block+256, job);
            Check(UpdateProcThreadAttribute(list, 0, 0x2000d, block+256, 8, 0, 0));
            if (container) {
                r.outcome = "container";
                containerName = "Aurora.Probe." + Guid.NewGuid().ToString("N");
                int hr = CreateAppContainerProfile(containerName, containerName, containerName, IntPtr.Zero, 0, out sid);
                if (hr != 0) { r.error=hr; return; }
                // 私有夹具目录授予容器 SID；私有根只授不继承的 ReadAttributes/Traverse 供 realpath 的 lstat，
                // 不授权列目录或读取根下哨兵；宿主目录与宿主 ACL 均不改动。
                var containerSid = new SecurityIdentifier(sid);
                GrantRootMetadata(rootDir, containerSid);
                Grant(cwd, containerSid, FileSystemRights.Modify | FileSystemRights.Synchronize);
                Grant(temp, containerSid, FileSystemRights.Modify | FileSystemRights.Synchronize);
                string toolchain = Path.Combine(rootDir, "toolchain");
                if (Directory.Exists(toolchain))
                    GrantTree(toolchain, containerSid, FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
                Marshal.StructureToPtr(new Capabilities { sid=sid }, block+264, false);
                Check(UpdateProcThreadAttribute(list, 0, 0x20009, block+264, 24, 0, 0));
                if (r.shell == "node") {
                    hOut = CreateFileW(Path.Combine(projectDir, "build-stdout.txt"), 0x40000000, 3, 0, 2, 0, 0);
                    hErr = CreateFileW(Path.Combine(projectDir, "build-stderr.txt"), 0x40000000, 3, 0, 2, 0, 0);
                    Check(hOut != new IntPtr(-1) && hErr != new IntPtr(-1));
                    SetHandleInformation(hOut, 1, 1);
                    SetHandleInformation(hErr, 1, 1);
                    Marshal.WriteIntPtr(block+288, hOut);
                    Marshal.WriteIntPtr(block+296, hErr);
                    Check(UpdateProcThreadAttribute(list, 0, 0x20002, block+288, 16, 0, 0));
                    Marshal.WriteInt32(block+60, 0x100); // STARTF_USESTDHANDLES
                    Marshal.WriteIntPtr(block+88, hOut);
                    Marshal.WriteIntPtr(block+96, hErr);
                }
            } else {
                r.outcome = "openToken";
                Check(OpenProcessToken(-1, 0x000a, out source));
                Check(ConvertStringSidToSidW("S-1-5-32-545", out sid));
                Marshal.WriteIntPtr(block+264, sid);
                r.outcome = "createRestrictedToken";
                Check(CreateRestrictedToken(source, 1, 0, 0, 0, 0, 1, block+264, out restricted));
            }
            Marshal.WriteInt32(block,112);
            Marshal.WriteIntPtr(block,104,list);
            string system = Environment.SystemDirectory;
            env = AllocEnvironment(EnvironmentText(cmd, system, temp, nodeDirChild));
            var command = new StringBuilder("\"" + app + "\" " + args);
            const int flags = 0x08080400;
            r.outcome = "creation";
            bool inherit = r.shell == "node" && hOut != 0;
            r.started = container
                ? CreateProcessW(app, command, 0, 0, inherit, flags, env, cwd, block, out pi)
                : CreateProcessAsUserW(restricted, app, command, 0, 0, inherit, flags, env, cwd, block, out pi);
            if (!r.started) {
                r.error=Marshal.GetLastWin32Error();
                if (r.error == 5) r.outcome = "privilege-missing";
                return;
            }
            if(fault=="revoke" || fault=="crash" || fault=="cancel" || fault=="exit"){
                string ready=Path.Combine(projectDir,"ready.txt");
                for(int i=0;i<300 && !File.Exists(ready);i++)System.Threading.Thread.Sleep(10);
                r.revoked=File.Exists(ready) && Counts(job).active>=2 && WaitForSingleObject(pi.process,0)==258;
                r.outcome=r.revoked?"revoked":"not-ready";
                if(r.revoked){
                    r.port=int.Parse(File.ReadAllText(Path.Combine(projectDir,"port.txt")));
                    using var probe=new TcpListener(IPAddress.Loopback,r.port);
                    probe.ExclusiveAddressUse=true;
                    try {probe.Start();}
                    catch(SocketException ex) when(ex.SocketErrorCode==SocketError.AddressAlreadyInUse){r.portBusy=true;}
                    if(fault=="cancel"){r.revoked=false;r.outcome="cancelled";}
                    if(fault=="exit"){
                        r.revoked=false;
                        var timer=Stopwatch.StartNew();
                        File.WriteAllText(Path.Combine(projectDir,"stop.txt"),"stop");
                        Check(WaitForSingleObject(pi.process,4000)==0);
                        Check(GetExitCodeProcess(pi.process,out r.exitCode));
                        r.cleanupMs=timer.ElapsedMilliseconds;
                        r.outcome=r.exitCode==0?"exited":"unexpected-exit";
                    }
                }
                if(fault=="crash" && r.revoked){
                    r.revoked=false;
                    var timer=Stopwatch.StartNew();
                    Check(TerminateProcess(pi.process, 99));
                    Check(WaitForSingleObject(pi.process,1000)==0);
                    Check(GetExitCodeProcess(pi.process,out r.exitCode));
                    r.cleanupMs=timer.ElapsedMilliseconds;
                    r.outcome=r.exitCode==99?"parent-exited":"unexpected-exit";
                }
                return;
            }
            if (WaitForSingleObject(pi.process, 8000) != 0) { r.outcome="timeout"; return; }
            Check(GetExitCodeProcess(pi.process, out r.exitCode));
            r.outcome="observed";
        } catch (Win32Exception e) {
            r.error=e.NativeErrorCode;
        } finally {
            try {
                if (job != 0) {
                    var counts = Counts(job);
                    if (counts.active > 0) {
                        var elapsed=Stopwatch.StartNew();
                        Check(TerminateJobObject(job, 1));
                        for (int i=0; i<100 && counts.active>0; i++) {
                            System.Threading.Thread.Sleep(20);
                            counts=Counts(job);
                        }
                        r.cleanupMs+=elapsed.ElapsedMilliseconds;
                    }
                    r.processes=counts.total;
                    r.active=counts.active;
                }
            } finally {
                if (job != 0) CloseHandle(job);
                if (hOut != 0) CloseHandle(hOut);
                if (hErr != 0) CloseHandle(hErr);
                if (pi.thread != 0) CloseHandle(pi.thread);
                if (pi.process != 0) CloseHandle(pi.process);
                if (restricted != 0) CloseHandle(restricted);
                if (source != 0) CloseHandle(source);
                if (initialized) DeleteProcThreadAttributeList(list);
                if (sid != 0) { if (container) FreeSid(sid); else LocalFree(sid); }
                if (containerName != null) DeleteAppContainerProfile(containerName);
                Marshal.FreeHGlobal(env);
                Marshal.FreeHGlobal(list);
                Marshal.FreeHGlobal(block);
            }
        }
    }

    static string EnvironmentText(string cmd, string system, string temp, string nodeDir)
    {
        // 不向受限进程传递真实用户的 APPDATA / LOCALAPPDATA / USERPROFILE：改为每轮私有目录。
        string path = string.IsNullOrEmpty(nodeDir) ? system : nodeDir + ";" + system;
        return $"APPDATA={temp}\0ComSpec={cmd}\0CI=true\0LOCALAPPDATA={temp}\0PATH={path}\0PATHEXT=.COM;.EXE;.BAT;.CMD\0" +
            $"PNPM_HOME={temp}\0SystemRoot={Path.GetDirectoryName(system)}\0TEMP={temp}\0TMP={temp}\0USERPROFILE={temp}";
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

    static void Grant(string path, SecurityIdentifier sid, FileSystemRights rights)
    {
        if (!Directory.Exists(path)) return;
        var dir = new DirectoryInfo(path);
        var security = dir.GetAccessControl();
        security.AddAccessRule(new FileSystemAccessRule(sid, rights,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        dir.SetAccessControl(security);
        foreach (string file in Directory.GetFiles(path))
        {
            var info = new FileInfo(file);
            var fileSecurity = info.GetAccessControl();
            fileSecurity.AddAccessRule(new FileSystemAccessRule(sid, rights, AccessControlType.Allow));
            info.SetAccessControl(fileSecurity);
        }
    }

    static void GrantTree(string path, SecurityIdentifier sid, FileSystemRights rights)
    {
        Grant(path, sid, rights);
        foreach (string sub in Directory.GetDirectories(path, "*", SearchOption.AllDirectories))
            Grant(sub, sid, rights);
    }

    // Marshal.StringToHGlobalUni 会在第一个 NUL 处截断；环境块必须显式写出双 NUL 终止。
    static IntPtr AllocEnvironment(string text)
    {
        byte[] bytes = Encoding.Unicode.GetBytes(text + "\0\0");
        IntPtr pointer = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, pointer, bytes.Length);
        return pointer;
    }
}
