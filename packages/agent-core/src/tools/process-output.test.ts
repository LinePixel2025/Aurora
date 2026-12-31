import { describe, expect, it } from 'vitest'
import { ProcessByteBuffer, isPasswordPromptTail, sanitizeProcessText } from './process-output.js'

describe('ProcessByteBuffer（T06.3 有界字节缓冲与游标）', () => {
  it('10 MiB 输出洪峰下常驻缓冲不超 256 KiB，单次读取不超 16 KiB 且丢失字节数精确', () => {
    const ring = new ProcessByteBuffer()
    const chunk = Buffer.alloc(64 * 1024, 0x61) // 'a'
    for (let i = 0; i < 160; i++) ring.append(chunk) // 10 MiB
    expect(ring.newestByte).toBe(10 * 1024 * 1024)
    expect(ring.bufferedBytes).toBe(256 * 1024)
    expect(ring.oldestByte).toBe(10 * 1024 * 1024 - 256 * 1024)
    expect(ring.capacityBytes).toBe(256 * 1024)

    const first = ring.read({ cursor: 0, maxBytes: 64 * 1024 })
    expect(first.lostBytes).toBe(10 * 1024 * 1024 - 256 * 1024)
    expect(first.truncated).toBe(true)
    // 单次硬顶 16 KiB，即使调用方请求 64 KiB
    expect(first.rawBytes).toBe(16 * 1024)

    // 末尾游标读取能读到最后的完整字节
    const tail = ring.read({ cursor: 10 * 1024 * 1024 - 100 })
    expect(tail.rawBytes).toBe(100)
    expect(tail.lostBytes).toBe(0)
    expect(tail.eof).toBe(true)
    expect(tail.text.length).toBe(100)

    expect(() => ring.read({ cursor: -1 })).toThrow('E_PROCESS_CURSOR')
    expect(() => ring.read({ cursor: ring.newestByte + 1 })).toThrow('E_PROCESS_CURSOR')
    expect(() => ring.read({ cursor: 1.5 })).toThrow('E_PROCESS_CURSOR')
  })

  it('多字节中文跨 append 块与跨 read 游标切分均不乱码、不重字、不漏字', () => {
    const ring = new ProcessByteBuffer({ capacityBytes: 64 })
    const full = '甲'.repeat(200) // 600 字节 UTF-8，远超 64 字节容量
    const bytes = new TextEncoder().encode(full)
    // 以 1 字节一块喂入，模拟最恶劣跨块切分
    for (const b of bytes) ring.append(Uint8Array.of(b))
    // 再从旧游标读已发生覆盖（读到剩下的部分）
    const collected: string[] = []
    let cursor = 0
    for (let guard = 0; guard < 100; guard++) {
      const r = ring.read({ cursor, maxBytes: 7 }) // 非 3 倍数块，强制跨 read 切分
      collected.push(r.text)
      cursor = r.nextCursor
      if (r.eof) break
    }
    const joined = collected.join('')
    expect(joined).toBe('甲'.repeat(21)) // 末尾 64 字节起点对齐到下一个完整「甲」，共 21 个完整字符
    expect(joined.includes('�')).toBe(false)
    expect(cursor).toBe(bytes.length)

    // flush 后末尾残缺字节收尾，不无限挂起
    const flushed = ring.read({ cursor, flush: true })
    expect(flushed.eof).toBe(true)
    expect(flushed.nextCursor).toBe(bytes.length)
  })

  it('小块边界跨 read：下一个完整字符在未达 maxBytes 时不拆半', () => {
    const ring = new ProcessByteBuffer()
    ring.append(new TextEncoder().encode('ab中文'))
    const r1 = ring.read({ cursor: 0, maxBytes: 4 }) // 'ab' (2B) + 中(3B) = 5B，第4字节是中首字节
    expect(r1.text).toBe('ab')
    expect(r1.nextCursor).toBe(2)
    const r2 = ring.read({ cursor: r1.nextCursor })
    expect(r2.text).toBe('中文')
    expect(r2.nextCursor).toBe(8)
  })

  it('剥离 ANSI 控制序列、折叠进度条回车并脱敏秘密键值', () => {
    const input =
      '\x1b[31mError\x1b[0m\nprogress 10%\rprogress 100%\r\npassword=hunter2 token: "abc.def.ghi" Authorization: Bearer abcdefghijklmnop'
    const out = sanitizeProcessText(input)
    expect(out).not.toContain('\x1b')
    expect(out).not.toContain('hunter2')
    expect(out).not.toContain('abc.def.ghi')
    expect(out).not.toContain('abcdefghijklmnop')
    expect(out).toContain('progress 100%')
    expect(out).not.toContain('progress 10%')
    expect(out).toContain('password=***')
  })

  it('识别密码/令牌提示尾部，普通日志行不误报', () => {
    expect(isPasswordPromptTail('Starting...\nPassword: ')).toBe(true)
    expect(isPasswordPromptTail('输入密码：')).toBe(true)
    expect(isPasswordPromptTail('Enter passphrase: ')).toBe(true)
    expect(isPasswordPromptTail('token: 12345 generated ok\n')).toBe(false)
    expect(isPasswordPromptTail('正常输出完成')).toBe(false)
  })
})
