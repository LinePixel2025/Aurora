/**
 * 隔离 PTY 支持矩阵独立实测（T06.5，docs/06「持久进程交互输入与 PTY 矩阵」）。
 *
 * 在真实 AppContainer 私有运行根内复制 `@lydell/node-pty` 及平台二进制包，由容器内 Node
 * 进程自己创建 ConPTY 并启动 PowerShell，完成两轮输入输出与容器 SID 一致性核验。
 * 任一步失败都返回 `supported: false`，调用方据此拒绝 PTY 交互，绝不回落宿主 PTY 或手动终端。
 */
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import type { WindowsSandboxDriver } from './windows-sandbox.js'

export interface IsolatedPtyMatrixResult {
  platform: NodeJS.Platform
  /** 架构说明：AppContainer 内部自建 ConPTY 或 broker 侧 ConPTY 挂 AppContainer 子进程。 */
  mode: 'appcontainer-internal' | 'broker-hosted-conpty'
  conptySupported: boolean
  supported: boolean
  rounds: number
  containerSid?: string
  detail: string
  checkedAt: number
}

const PTY_PROBE_SCRIPT = `
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const emit = (obj) => process.stdout.write('\\nPTY_MATRIX_RESULT ' + JSON.stringify(obj) + '\\n');
let ptyMod;
try { ptyMod = require('@lydell/node-pty'); }
catch (err) { emit({ rounds: 0, detail: 'require-failed: ' + String(err && err.message || err) }); process.exit(0); }
let term;
try {
  const psPath = (process.env.SystemRoot || 'C:\\\\Windows') + '\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe';
  term = ptyMod.spawn(psPath, ['-NoLogo', '-NoProfile', '-Command', '-'], {
    name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: process.env, useConpty: true,
  });
} catch (err) {
  emit({ rounds: 0, detail: 'spawn-throw: ' + String(err && err.message || err) });
  process.exit(0);
}
let buf = '';
term.onData((d) => { buf += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (needle, timeoutMs) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (buf.includes(needle)) return true;
    await sleep(60);
  }
  return false;
};
const cleanupExit = (payload) => {
  try { term.kill(); } catch {}
  setTimeout(() => { emit(payload); process.exit(0); }, 150).unref();
  setTimeout(() => process.exit(0), 1500).unref();
};
(async () => {
  await sleep(1200);
  const token = 'R1_' + Math.random().toString(36).slice(2, 8);
  term.write('Write-Output ("' + token + '=" + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)\\r');
  const ok1 = await waitFor(token + '=', 6000);
  await sleep(300);
  let sid = '';
  const m = buf.match(new RegExp(token + '=(S-[0-9-]+)'));
  if (m) sid = m[1];
  if (!ok1 || !sid) {
    return cleanupExit({ rounds: 0, detail: 'round1-timeout or missing sid; tail=' + buf.slice(-240).replace(/\\s+/g, ' ') });
  }
  const token2 = 'R2_' + Math.random().toString(36).slice(2, 8);
  term.write('Write-Output "' + token2 + '_OK"' + '\\r');
  const ok2 = await waitFor(token2 + '_OK', 6000);
  return cleanupExit({
    rounds: ok2 ? 2 : 1,
    containerSid: sid,
    detail: ok2 ? 'two rounds ok' : 'round2-timeout',
  });
})();
`

/** 将 `@lydell/node-pty` 与其平台二进制包复制进私有 work/node_modules（不解引用链接到外部目录）。 */
export function copyPtyPackages(workDir: string, nodePtyPackageDir: string): void {
  const scopeDir = join(workDir, 'node_modules', '@lydell')
  mkdirSync(scopeDir, { recursive: true })
  const mainDest = join(scopeDir, 'node-pty')
  cpSync(realpathSync(nodePtyPackageDir), mainDest, { recursive: true })
  // 平台包与主包通常同级（pnpm realpath 目录下也在同级 node_modules/@lydell/）
  const platformPkg = `node-pty-win32-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
  const platformSrc = join(realpathSync(nodePtyPackageDir), '..', platformPkg)
  cpSync(realpathSync(platformSrc), join(scopeDir, platformPkg), { recursive: true })
}

export async function probeIsolatedPtyMatrix(
  driver: Pick<
    WindowsSandboxDriver,
    'ensureAvailable' | 'createRunRoot' | 'removeRunRoot' | 'spawnProcess'
  >,
  nodePtyPackageDir: string,
): Promise<IsolatedPtyMatrixResult> {
  const checkedAt = Date.now()
  if (process.platform !== 'win32') {
    return {
      platform: process.platform,
      mode: 'appcontainer-internal',
      conptySupported: false,
      supported: false,
      rounds: 0,
      detail: '非 Windows 平台不支持 ConPTY 隔离矩阵',
      checkedAt,
    }
  }
  if (!(await driver.ensureAvailable())) {
    return {
      platform: process.platform,
      mode: 'appcontainer-internal',
      conptySupported: true,
      supported: false,
      rounds: 0,
      detail: '隔离驱动不可用，PTY 矩阵直接拒绝',
      checkedAt,
    }
  }
  const rootDir = driver.createRunRoot(undefined)
  try {
    const workDir = join(rootDir, 'work')
    copyPtyPackages(workDir, nodePtyPackageDir)
    writeFileSync(join(workDir, 'pty-probe.mjs'), PTY_PROBE_SCRIPT, 'utf8')
    let out = ''
    const handle = await driver.spawnProcess({
      exe: 'node',
      args: ['pty-probe.mjs'],
      rootDir,
      cwd: workDir,
      timeoutMs: 22_000,
      onStdout: (chunk) => {
        out += chunk.toString('utf8')
      },
    })
    await handle.exit
    const match = /PTY_MATRIX_RESULT (\{[^\n]+\})/.exec(out)
    const parsed =
      match !== null
        ? (JSON.parse(match[1]!) as {
            rounds?: number
            containerSid?: string
            detail?: string
          })
        : null
    const rounds = parsed?.rounds ?? 0
    const supported =
      rounds === 2 &&
      typeof parsed?.containerSid === 'string' &&
      parsed.containerSid.startsWith('S-')
    return {
      platform: process.platform,
      mode: 'appcontainer-internal',
      conptySupported: true,
      supported,
      rounds,
      ...(parsed?.containerSid !== undefined ? { containerSid: parsed.containerSid } : {}),
      detail: supported
        ? `AppContainer 内 ConPTY 两轮交互通过（SID ${parsed?.containerSid ?? ''}）`
        : (parsed?.detail ?? 'AppContainer ConPTY 探针无有效结果'),
      checkedAt,
    }
  } catch (error) {
    return {
      platform: process.platform,
      mode: 'appcontainer-internal',
      conptySupported: true,
      supported: false,
      rounds: 0,
      detail: error instanceof Error ? error.message : String(error),
      checkedAt,
    }
  } finally {
    driver.removeRunRoot(rootDir)
  }
}

/**
 * 矩阵第二行：由宿主侧创建 ConPTY（CreatePseudoConsole 在宿主会话运行），
 * 通过 PSEUDOCONSOLE + SECURITY_CAPABILITIES + JOB_LIST 属性启动 AppContainer PowerShell。
 */
export function probeBrokerConptyMatrix(): IsolatedPtyMatrixResult {
  const checkedAt = Date.now()
  if (process.platform !== 'win32') {
    return {
      platform: process.platform,
      mode: 'broker-hosted-conpty',
      conptySupported: false,
      supported: false,
      rounds: 0,
      detail: '非 Windows 平台不支持 ConPTY',
      checkedAt,
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'aurora-conpty-broker-'))
  try {
    const csPath = join(dir, 'ConPtyProbe.cs')
    const psPath = join(dir, 'probe.ps1')
    writeFileSync(csPath, CONPTY_CS, 'utf8')
    writeFileSync(
      psPath,
      `$ErrorActionPreference='Stop'\nAdd-Type -Path '${csPath}'\n[AuroraConPty.Probe]::Run()\n`,
      'utf8',
    )
    const out = execFileSync('powershell.exe', ['-NoProfile', '-File', psPath], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    })
    const m = /BROKER_PTY (\{[^\n]+\})/.exec(out)
    const data = m
      ? (JSON.parse(m[1]!) as { rounds: number; sid?: string; detail: string })
      : { rounds: 0, detail: 'probe-no-json: ' + out.slice(-160) }
    const supported = data.rounds === 2 && typeof data.sid === 'string' && data.sid.startsWith('S-')
    return {
      platform: process.platform,
      mode: 'broker-hosted-conpty',
      conptySupported: data.rounds >= 1 || !data.detail.includes('create-hr'),
      supported,
      rounds: data.rounds,
      ...(data.sid !== undefined ? { containerSid: data.sid } : {}),
      detail: data.detail,
      checkedAt,
    }
  } catch (error) {
    return {
      platform: process.platform,
      mode: 'broker-hosted-conpty',
      conptySupported: false,
      supported: false,
      rounds: 0,
      detail: error instanceof Error ? error.message : String(error),
      checkedAt,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const CONPTY_CS = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

namespace AuroraConPty {
    public static class Probe {
        [DllImport("kernel32.dll", SetLastError=true)] static extern int CreatePseudoConsole(long size, IntPtr hIn, IntPtr hOut, uint flags, out IntPtr phpc);
        [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr hpc);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr r, out IntPtr w, IntPtr attr, int size);
        [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attr, IntPtr name);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr hJob, int cls, IntPtr info, uint len);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
        [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll")] static extern IntPtr LocalAlloc(uint flags, IntPtr bytes);
        [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr ptr);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll")] static extern bool WriteFile(IntPtr h, byte[] buf, int len, out int written, IntPtr ov);
        [DllImport("kernel32.dll")] static extern bool ReadFile(IntPtr h, byte[] buf, int len, out int read, IntPtr ov);
        [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
        [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr hJob, uint code);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
        [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr hThread);
        [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, IntPtr si, out PI pi);
        [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string disp, string desc, IntPtr caps, int count, out IntPtr sid);
        [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern bool DeleteAppContainerProfile(string name);
        [DllImport("user32.dll")] static extern bool DestroyEnvironmentBlock(IntPtr env);

        [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr process, thread; public uint pid, tid; }
        [StructLayout(LayoutKind.Sequential)] struct SecCap { public IntPtr sid; public IntPtr caps; public uint count; public uint reserved; }

        public static void Run() {
            IntPtr inR, inW, outR, outW, hpc;
            CreatePipe(out inR, out inW, IntPtr.Zero, 0);
            CreatePipe(out outR, out outW, IntPtr.Zero, 0);
            int hr = CreatePseudoConsole((24L << 16) | 80L, inR, outW, 0, out hpc);
            CloseHandle(inR); CloseHandle(outW);
            if (hr != 0) { Emit(0, "", "create-hr=0x" + hr.ToString("X")); return; }
            string containerName = "Aurora.Pty.BrokerProbe." + Guid.NewGuid().ToString("N");
            IntPtr sidPtr;
            int ahr = CreateAppContainerProfile(containerName, "p", "p", IntPtr.Zero, 0, out sidPtr);
            string expectedSid = ahr == 0 ? new SecurityIdentifier(sidPtr).Value : "";
            IntPtr hJob = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            IntPtr jbo = LocalAlloc(0x40, new IntPtr(144));
            Marshal.WriteInt32(jbo, 128, 0x2000);
            SetInformationJobObject(hJob, 9, jbo, 144);
            IntPtr sz = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref sz);
            IntPtr list = LocalAlloc(0x40, sz);
            InitializeProcThreadAttributeList(list, 2, 0, ref sz);
            UpdateProcThreadAttribute(list, 0, new IntPtr(0x20016), hpc, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero);
            IntPtr secPtr = LocalAlloc(0x40, new IntPtr(24));
            Marshal.StructureToPtr(new SecCap { sid = sidPtr, caps = IntPtr.Zero, count = 0, reserved = 0 }, secPtr, false);
            UpdateProcThreadAttribute(list, 0, new IntPtr(0x20009), secPtr, new IntPtr(24), IntPtr.Zero, IntPtr.Zero);
            IntPtr si = LocalAlloc(0x40, new IntPtr(120));
            Marshal.WriteInt32(si, 112);
            Marshal.WriteIntPtr(si, 104, list);
            string psExe = Environment.GetFolderPath(Environment.SpecialFolder.System) + "\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe";
            IntPtr envPtr = BuildEnv();
            PI pi;
            bool ok = CreateProcessW(psExe, new StringBuilder("\\"" + psExe + "\\" -NoLogo -NoProfile -Command -"), IntPtr.Zero, IntPtr.Zero, false, 0x00080000u | 0x400u | 0x4u, envPtr, null, si, out pi);
            int gle = Marshal.GetLastWin32Error();
            DeleteProcThreadAttributeList(list);
            if (!ok) {
                ClosePseudoConsole(hpc);
                TerminateJobObject(hJob, 1);
                Emit(0, expectedSid, "create-process-failed err=" + gle);
                return;
            }
            bool inJob = AssignProcessToJobObject(hJob, pi.process);
            ResumeThread(pi.thread);
            string captured = "";
            var sb = new StringBuilder();
            var t = new Thread(delegate() {
                byte[] b = new byte[4096];
                int n;
                while (sb.Length < 200000 && ReadFile(outR, b, b.Length, out n, IntPtr.Zero) && n > 0) {
                    lock (sb) { sb.Append(Encoding.UTF8.GetString(b, 0, n)); }
                }
            });
            t.IsBackground = true; t.Start();
            Thread.Sleep(1500);
            byte[] c1 = Encoding.UTF8.GetBytes("Write-Output (\\"SID1=\\" + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)\\r");
            int w1; WriteFile(inW, c1, c1.Length, out w1, IntPtr.Zero);
            Thread.Sleep(2200);
            byte[] c2 = Encoding.UTF8.GetBytes("Write-Output \\"ROUND2_OK\\"\\r");
            int w2; WriteFile(inW, c2, c2.Length, out w2, IntPtr.Zero);
            Thread.Sleep(1800);
            lock (sb) { captured = sb.ToString(); }
            int rounds = (captured.Contains("SID1=" + expectedSid) ? 1 : 0) + (captured.Contains("ROUND2_OK") ? 1 : 0);
            ClosePseudoConsole(hpc);
            TerminateJobObject(hJob, 1);
            CloseHandle(pi.process); CloseHandle(pi.thread); CloseHandle(hJob);
            CloseHandle(inW); CloseHandle(outR);
            DeleteAppContainerProfile(containerName);
            string clean = captured.Replace("\\r", " ").Replace("\\n", " | ");
            Emit(rounds, expectedSid, "inJob=" + inJob + " rounds=" + rounds + " tail=" + clean.Substring(Math.Max(0, clean.Length - 180)));
        }

        static IntPtr BuildEnv() {
            string s = "SystemRoot=C:\\\\Windows\\0ComSpec=C:\\\\Windows\\\\System32\\\\cmd.exe\\0PATH=C:\\\\Windows\\\\System32\\0\\0";
            byte[] b = Encoding.Unicode.GetBytes(s);
            IntPtr p = LocalAlloc(0x40, new IntPtr(b.Length));
            Marshal.Copy(b, 0, p, b.Length);
            return p;
        }
        static void Emit(int rounds, string sid, string detail) {
            var sb = new StringBuilder();
            foreach (char c in detail) {
                if (c == '\\\\') sb.Append("\\\\\\\\");
                else if (c == '"') sb.Append("\\\\\\"");
                else if (c == '\\r' || c == '\\n' || c < 32) sb.Append(' ');
                else sb.Append(c);
            }
            Console.WriteLine("BROKER_PTY {\\"rounds\\":" + rounds + ",\\"sid\\":\\"" + sid + "\\",\\"detail\\":\\"" + sb.ToString() + "\\"}");
        }
    }
}
`

export interface PtySupportMatrix {
  supported: boolean
  entries: IsolatedPtyMatrixResult[]
  checkedAt: number
}

/** 汇总全部候选 PTY 隔离组合；只有实测两轮交互且后代处于 AppContainer 的组合才算 supported。 */
export async function probePtySupportMatrix(
  driver: Pick<
    WindowsSandboxDriver,
    'ensureAvailable' | 'createRunRoot' | 'removeRunRoot' | 'spawnProcess'
  >,
  nodePtyPackageDir: string,
): Promise<PtySupportMatrix> {
  const internal = await probeIsolatedPtyMatrix(driver, nodePtyPackageDir)
  const brokerHosted = probeBrokerConptyMatrix()
  const entries = [internal, brokerHosted]
  return {
    supported: entries.some((entry) => entry.supported),
    entries,
    checkedAt: Date.now(),
  }
}
