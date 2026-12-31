/* global process */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import puppeteer from 'puppeteer-core'

import { judgeCase } from '../../../scripts/upgrade-judges.mjs'

async function judgeResume(userData, status, trialEntry) {
  const sessions = join(userData, 'sessions')
  const files = (await readdir(sessions)).filter((name) => /^center-.*\.jsonl$/.test(name))
  if (files.length !== 1) throw new Error('Expected one isolated Center history')
  const history = (await readFile(join(sessions, files[0]), 'utf8'))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line))
    .filter((record) => record.type === 'message')
    .map((record) => record.message)
  const users = history.filter((m) => m.role === 'user')
  const initial = users[0]?.requestId
  if (!initial || users[0].content !== 'AURORA_JOB_LOOP') throw new Error('Missing original prompt')
  const resumed = history.filter((m) => m.requestId !== initial)
  const answer = resumed.at(-1)
  const observation = {
    terminal: status,
    checks: {
      singleExecutor: { executors: [...new Set(resumed.map((m) => m.requestId))] },
      historyOnce: { count: users.length },
      output: {
        content: answer?.role === 'assistant' ? answer.content : '',
        expected: trialEntry ? 'M05_OK' : 'AURORA_STUB_OK 任务已收敛（第 3 轮工具结果之后）。',
      },
    },
  }
  const result = judgeCase('M05', observation)
  console.log(JSON.stringify(result))
  if (!result.passed) throw new Error('M05 persisted history mismatch')
  return observation
}

export async function runRace({ trialEntry, root, port, baseUrl, browserPath, password, login }) {
  const desktop = fileURLToPath(new URL('../../../apps/desktop/', import.meta.url))
  const userData = join(root, 'desktop')
  await mkdir(userData)
  const env = {
    ...process.env,
    AURORA_SMOKE: '1',
    AURORA_SMOKE_WORKSPACE: userData,
    AURORA_SMOKE_PHASE: 'center-race',
    AURORA_RACE_PORT: String(port),
    AURORA_RACE_PASSWORD: password,
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.AURORA_CAPTURE
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(
    join(desktop, 'node_modules/electron/dist/electron.exe'),
    [trialEntry ?? desktop],
    {
      env,
      cwd: desktop,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let fail = ''
  child.stdout.on('data', (data) => {
    if (String(data).includes('Center race failed')) fail = 'Desktop failed'
  })
  child.stderr.on('data', (data) => {
    if (String(data).includes('Center race failed')) fail = 'Desktop failed'
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
  async function waitFor(name) {
    for (let n = 0; n < (trialEntry ? 1800 : 400); n++) {
      if (existsSync(join(userData, name))) return
      if (child.exitCode !== null) throw new Error((fail || 'Desktop exited') + ' before ' + name)
      await sleep(50)
    }
    throw new Error('Timed out waiting for ' + name)
  }
  let browser
  try {
    await waitFor('connected')
    browser = await puppeteer.launch({ executablePath: browserPath, headless: true })
    const page = await browser.newPage()
    await page.setViewport({ width: 1520, height: 900 })
    page.setDefaultTimeout(12000)
    const cdp = await page.createCDPSession()
    await cdp.send('Network.enable')
    let remote = 0
    let remoteId, acknowledgement
    cdp.on('Network.webSocketFrameSent', ({ response }) => {
      if (response.opcode !== 1 || !response.payloadData.startsWith('{')) return
      const frame = JSON.parse(response.payloadData)
      if (frame.type === 'session.resumeJob') {
        remote++
        remoteId = frame.requestId
      }
    })
    cdp.on('Network.webSocketFrameReceived', ({ response }) => {
      if (!remoteId || response.opcode !== 1 || !response.payloadData.startsWith('{')) return
      const frame = JSON.parse(response.payloadData)
      if (frame.type === 'result' && frame.requestId === remoteId) {
        acknowledgement = frame.ok && frame.data?.agentRequestId ? 'ok' : frame.error
      }
    })
    await page.goto(baseUrl + '/#/login')
    await login(page)
    await page.waitForFunction(() =>
      document.querySelector('[data-field="shell.ws"]')?.textContent.includes('已连接'),
    )
    await page.click('[data-action="console.new-session"]')
    const composer = '[data-field="chat.composer-input"]'
    await page.waitForSelector(composer, { visible: true })
    await page.type(composer, 'AURORA_JOB_LOOP')
    await page.click('[data-action="chat.send"]')
    await waitFor('paused')
    const selector = '[data-action="chat.job-resume"]'
    await page.waitForSelector(selector, { visible: true })
    const at = Date.now() + 1200
    await writeFile(join(userData, 'start'), String(at))
    await rename(join(userData, 'start'), join(userData, 'barrier'))
    const click = await page.evaluate(
      async (sel, t) => {
        await new Promise((resolve) => setTimeout(resolve, t - Date.now()))
        const time = Date.now()
        const button = document.querySelector(sel)
        if (!button || button.disabled) throw new Error('Resume button unavailable')
        button.click()
        return time
      },
      selector,
      // Account for transport before the local IPC can hide the remote control.
      at - 12,
    )
    await waitFor('race.json')
    const check = JSON.parse(await readFile(join(userData, 'race.json'), 'utf8'))
    const skew = Math.abs(click - check.local.time)
    delete check.local.time
    await page.waitForFunction(
      () =>
        document.querySelector('[data-field="chat.job-status"]')?.textContent.trim() === '已完成',
    )
    for (let n = 0; n < 100 && !acknowledgement; n++) await sleep(25)
    console.log(JSON.stringify({ check, skew, remote, acknowledgement }))
    const outcomes = [check.local.code, acknowledgement]
    await writeFile(join(userData, 'observed'), '1')
    if (
      !check.pass ||
      !outcomes.includes('ok') ||
      !outcomes.some((code) => code === 'E_BUSY' || code === 'E_JOB_STATE') ||
      skew > 100 ||
      remote !== 1 ||
      (await Promise.race([closed, sleep(5000).then(() => -1)])) !== 0
    )
      throw new Error('Race failed')
    const observation = await judgeResume(userData, check.status, trialEntry)
    console.log('PASS desktop + Center + browser')
    return { observation, skew, remote, outcomes }
  } finally {
    await browser?.close()
    if (child.exitCode === null) child.kill()
    await closed
  }
}
