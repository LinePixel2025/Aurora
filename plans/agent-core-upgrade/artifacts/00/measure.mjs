/* global process */
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const base = 'packages/agent-core/src/host/'
const src = readFileSync(base + 'agentHost.test.ts', 'utf8')
const file = base + 'upgrade-sample.test.ts'
const probe = `
it('baseline samples',async()=>{
 const samples={}
 for(let i=0;i<11;i++){
   async function take(key,fn){
     const start=performance.now()
     const value=await fn()
     if(i)(samples[key]??=[]).push(performance.now()-start)
     return value
   }
   const root=await mkdtemp(join(tmpdir(),'aurora-sample-'))
   try{
     const opt={dir:root,fs:nodeFileSystem}
     const s=new SessionStore(opt)
     await s.append('quick',{role:'user',content:'baseline'})
     await s.flush()
     expect(await take('load',()=>new SessionStore(opt).get('quick'))).toHaveLength(1)
     const disk=createFileJobStore(opt)
     const job=createJob({sessionId:'bench',id:'sample',text:'baseline',origin:'chat',maxRounds:5})
     await take('persist',async()=>{await disk.create(job);await disk.flush()})
     expect((await createFileJobStore(opt).list({sessionId:'bench'}))[0]?.id).toBe(job.id)
   }finally{await rm(root,{recursive:true,force:true})}
   const fs=new TestFileSystem()
   const jobs=createJobs(fs,tickingClock())
   let limit=1
   const h=await createHarness({fs,jobs,maxRounds:()=>limit,rounds:[{toolCalls:[{id:'first',name:'echo',arguments:'{}'}]},{text:'finished'}]})
   await h.send('start')
   await h.waitForDone()
   const paused=await waitForJob(jobs,j=>j.status==='paused')
   limit=12
   expect(await take('resume',async()=>{
     await h.send('resume','quick',{resumeJobId:paused.id})
     return waitForJob(jobs,j=>j.status==='done')
   })).toMatchObject({id:paused.id})
   const calls=Array.from({length:100},(_,n)=>({id:'echo-'+n,name:'echo',arguments:'{}'}))
   const tools=await createHarness({rounds:[{toolCalls:calls},{text:'done'}]})
   await take('tools100',async()=>{await tools.send('echo');await tools.waitForDone()})
   expect((await tools.sessions.get('quick')).filter(m=>m.role==='tool')).toHaveLength(100)
   const sh=await summaryHarness(async()=>'summary')
   await sh.sessions.append('quick',{role:'user',content:'这是很久以前的一段很长的对话内容'})
   await sh.sessions.append('quick',{role:'assistant',content:'好的'})
   await take('summary',async()=>{await sh.send('现在呢');await sh.waitForDone()})
   expect(sh.counter.summaryCalls).toBe(1)
   expect(sh.provider.calls[0]?.messages[0]?.content).toContain('summary')
 }
 const result=Object.fromEntries(Object.entries(samples).map(([key,ms])=>{
   const sorted=[...ms].sort((a,b)=>a-b)
   expect(ms).toHaveLength(10)
   return [key,{ms,median:(sorted[4]+sorted[5])/2}]
 }))
 await writeFile('baseline-times.json',JSON.stringify(result,null,2))
},30000)
`
const imports = `
import {nodeFileSystem} from '@aurora/shared'
import {createJob} from '../jobs/types.js'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
let summaryHarness
`
writeFileSync(
  file,
  imports +
    src
      .replace(
        '  async function createSummaryHarness',
        '  summaryHarness=createSummaryHarness\n  async function createSummaryHarness',
      )
      .replace('  function createJobs(', probe + '\n  function createJobs('),
  { flag: 'wx' },
)
try {
  process.exitCode =
    spawnSync(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', file, '-t', 'baseline samples'],
      { stdio: 'inherit' },
    ).status ?? 1
} finally {
  unlinkSync(file)
}
