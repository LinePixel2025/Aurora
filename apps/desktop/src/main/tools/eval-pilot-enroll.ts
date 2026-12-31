import { writeFile } from 'node:fs/promises'
import { BrowserWindow } from 'electron'
import { createSafeStorageCrypto } from '../crypto.js'

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><title>评测凭据</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>
body{margin:0;background:#f5f7fa;color:#1d2533;font:15px system-ui,sans-serif}main{margin:28px}
h1{font-size:21px;margin:0 0 15px}p{color:#444f60;margin:0 0 18px}label{display:block;margin:0 0 8px}
input{box-sizing:border-box;width:100%;padding:10px;border:1px solid #8590a0;border-radius:6px;font:inherit}
button{margin-top:18px;padding:9px 18px;background:#174fa0;color:white;border:0;border-radius:6px;font:inherit;cursor:pointer}
</style></head><body><main><h1>评测凭据</h1><p>Key 会加密保存在独立评测配置中。保存时不会发起模型请求。</p>
<form><label for="key">DeepSeek 测试 API Key</label><input id="key" type="password" required minlength="10" maxlength="512" autocomplete="off" spellcheck="false" autofocus>
<button type="submit">加密保存</button></form></main></body></html>`

export async function enrollFilePilotCredential(path: string): Promise<void> {
  const crypto = createSafeStorageCrypto()
  if (!crypto.isAvailable()) throw new Error('当前评测环境的安全存储不可用')
  const window = new BrowserWindow({
    title: '评测凭据',
    width: 500,
    height: 280,
    resizable: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  try {
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    const credential: unknown = await Promise.race([
      new Promise<undefined>((resolve) => window.once('closed', () => resolve(undefined))),
      window.webContents.executeJavaScript(`new Promise((resolve) => {
        const form = document.querySelector('form');
        const input = document.getElementById('key');
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const value = input.value.trim();
          input.value = '';
          resolve(value);
        }, { once: true });
      })`),
    ])
    if (typeof credential !== 'string' || credential.length < 10 || credential.length > 512) {
      throw new Error('未录入可用测试凭据')
    }
    const encrypted = crypto.encrypt(credential)
    if (!encrypted) throw new Error('测试凭据加密失败')
    await writeFile(path, encrypted, { flag: 'wx', mode: 0o600 })
    console.info('已加密保存评测凭据')
  } finally {
    if (!window.isDestroyed()) window.close()
  }
}
