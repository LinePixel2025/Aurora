import { spawn } from 'node:child_process'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCase } from './upgrade-crash-matrix.mjs'
import { judgeCase } from './upgrade-judges.mjs'

const baseline = process.env.AURORA_TRIAL_ROLE === 'baseline'
async function runDesktop() {
  const { verifyDesktopRace } = await import('../packages/center/verify/run.mjs')
  const current = fileURLToPath(new URL('../apps/desktop/out/main/', import.meta.url))
  const out = baseline
    ? fileURLToPath(
        new URL(
          '../node_modules/.cache/aurora-eval-34040bef/apps/desktop/out/main/',
          import.meta.url,
        ),
      )
    : current
  const port = new URL('./upgrade-recovery-port.mjs', import.meta.url).href
  let source = await readFile(join(out, 'index.js'), 'utf8')
  if (baseline) {
    const fixture = await readFile(join(current, 'index.js'), 'utf8')
    const start = fixture.indexOf('async function runCenterRace(')
    const end = fixture.indexOf('async function runSmokeTest(', start)
    const anchor = 'settings?.setSecret("llm.providers.smoke.apiKey", STUB_API_KEY);'
    if (start < 0 || end < start || source.split(anchor).length !== 2)
      throw Error('Race probe missing')
    source = source.replace(
      anchor,
      () =>
        anchor +
        '\n' +
        fixture.slice(start, end) +
        '\nif(smokePhase==="center-race"){try{await runCenterRace(target,userData);await stub.close();electron.app.exit(0)}catch{electron.app.exit(2)}return}\n',
    )
  }
  const a = source.indexOf('if (toolResults < JOB_LOOP_TOOL_ROUNDS) {')
  const b = source.indexOf('if (isRunCommandRequest(record))', a)
  if (a < 0 || a !== source.lastIndexOf('if (toolResults < JOB_LOOP_TOOL_ROUNDS) {') || b < a)
    throw Error('Test server hook not found')
  const hook = `
 import(${JSON.stringify(port)}).then(async ({exchange})=>{
 const action=await exchange({stage:'race',turn:toolResults,results:toolResults})
 if(action.name){
 if(action.name!=='list_dir'||action.args.path!=='.')throw Error('Unexpected command')
 sendSse(res,{choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_job_'+toolResults,type:'function',function:{name:'list_dir',arguments:JSON.stringify({path:'.'})}}]},finish_reason:null}]})
 sendSse(res,{choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:512,completion_tokens:16,total_tokens:528}})
 }else{
 sendSse(res,{choices:[{index:0,delta:{content:action.text},finish_reason:null}]})
 sendSseStop(res)
 }
 res.write('data: [DONE]\\n\\n')
 res.end()
 }).catch(()=>res.destroy())
 return
 }
 `
  const entry = join(out, 'trial-' + randomUUID() + '.js')
  await writeFile(entry, source.slice(0, a) + hook + source.slice(b), { flag: 'wx' })
  try {
    const { observation, skew, remote, outcomes } = await verifyDesktopRace(entry)
    return { observation, evidence: { skew, remote, outcomes } }
  } catch (error) {
    if (
      !baseline ||
      source.includes('session.resumeJob') ||
      !String(error).includes('chat.job-resume')
    )
      throw error
    return {
      observation: { terminal: 'failed', checks: {} },
      evidence: { paused: true, remoteResumeAvailable: false },
    }
  } finally {
    await unlink(entry)
  }
}

async function inspectFrozen(id) {
  const file = id === 'M03'
  const root = process.env.AURORA_TRIAL_PIPE
  const fixture = fileURLToPath(new URL('./upgrade-crash-fixture.mjs', import.meta.url))
  const args = [
    fixture,
    '--mode=run',
    '--live=true',
    '--frozen-pilot=true',
    '--dir=' + root,
    file ? '--effect=file' : '--effect=notify',
    file ? '--breakpoint=after-message' : '--breakpoint=after-effect',
  ]
  if (file) args.push('--reviseFiles=true')
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'ignore', 'inherit'],
    windowsHide: true,
  })
  const exit = await new Promise((resolve, reject) => {
    child.once('exit', resolve)
    child.once('error', reject)
  })
  const marker = JSON.parse(await readFile(join(root, 'kill-marker.json'), 'utf8'))
  if (exit === 0 || marker.externalCount !== 1) throw Error('No durable interruption')
  const { createFileJobStore, SessionStore, KernelAgentHost } =
    await import('../node_modules/.cache/aurora-eval-34040bef/packages/agent-core/dist/index.js')
  const { nodeFileSystem } =
    await import('../node_modules/.cache/aurora-eval-34040bef/packages/shared/dist/index.js')
  const jobs = createFileJobStore({
    dir: join(root, 'jobs'),
    fs: nodeFileSystem,
    writeDebounceMs: 0,
  })
  const history = await new SessionStore({
    dir: join(root, 'sessions'),
    fs: nodeFileSystem,
    writeDebounceMs: 0,
  }).get('s1')
  const items = await jobs.list({ sessionId: 's1' })
  const resumable = await jobs.listResumable()
  const content = await readFile(
    file ? join(root, 'target', 'effect.log') : join(root, 'work', 'notifications.log'),
    'utf8',
  )
  if (
    items.length !== 1 ||
    resumable.length ||
    !history.some((m) => m.role === 'user') ||
    typeof KernelAgentHost.prototype.reconcileInterrupted === 'function' ||
    content !== (file ? 'seed\neffect\n' : 'notify\n')
  )
    throw Error('Unexpected frozen restart state')
  return {
    observation: { terminal: 'failed', checks: {} },
    evidence: {
      status: items[0].status,
      resumable: resumable.length,
      externalCount: marker.externalCount,
      breakpoint: marker.breakpoint,
      history: history.length,
    },
  }
}

async function runRecovery(id) {
  if (baseline && ['M03', 'M04'].includes(id)) return inspectFrozen(id)
  const file = id === 'M03'
  if (!file && id !== 'M04') throw Error('Unknown case')
  const result = await runCase({
    live: true,
    ...(file
      ? { effect: 'file', breakpoint: 'after-result', reviseFiles: true }
      : { effect: 'notify', breakpoint: 'after-effect', reconcileNotice: true }),
  })
  if (!result.ok) throw Error('Crash matrix failed: ' + JSON.stringify(result.failures))
  return {
    observation: file ? result.revision : result.notice,
    evidence: { matrixPassed: result.ok },
  }
}
const id = process.argv[2]
const root = process.env.AURORA_TRIAL_PIPE
if (!root) throw Error('Missing trial directory')
try {
  const { observation, evidence } = await (id === 'M05' ? runDesktop() : runRecovery(id))
  const verdict = judgeCase(id, observation)
  await writeFile(join(root, 'verdict.json'), JSON.stringify({ verdict, evidence, observation }), {
    flag: 'wx',
  })
} catch (e) {
  console.error(e.stack?.slice(0, 500))
  process.exitCode = 2
}
