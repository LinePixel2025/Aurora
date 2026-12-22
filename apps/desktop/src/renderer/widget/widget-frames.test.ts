import { describe, expect, it, vi } from 'vitest'
import { widgetFrames } from './widget-frames'

const crop = { x: 0, y: 0, width: 300, height: 200, live: true, repeat: false }

function setup() {
  const present = vi.fn()
  let finish: (value: string) => void
  let fail: () => void
  const decode = vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        finish = resolve
        fail = reject
      }),
  )
  const submit = widgetFrames(decode, present)
  return { present, submit, decode, finish: (s: string) => finish(s), fail: () => fail() }
}

describe('widget frame presentation', () => {
  it('applies a move to the incoming frame only after decode and never clears on a corrupt JPEG', async () => {
    const { submit, finish, fail, present } = setup()
    submit({ ...crop, jpeg: 'a' })
    finish('a')
    await Promise.resolve()
    submit({ ...crop, jpeg: 'b' })
    submit({ ...crop, x: -32 })
    expect(present).toHaveBeenCalledTimes(1)
    finish('b')
    await Promise.resolve()
    expect(present).toHaveBeenLastCalledWith({ ...crop, x: -32 }, 'b')
    submit({ ...crop, jpeg: 'broken' })
    fail()
    await Promise.resolve()
    expect(present).toHaveBeenCalledTimes(2)
  })
  it('bounds backlog without starving a slow decoder', async () => {
    const { submit, finish, decode, present } = setup()
    for (const jpeg of ['a', 'b', 'c']) submit({ ...crop, jpeg })
    expect(decode).toHaveBeenCalledTimes(1)
    finish('a')
    await Promise.resolve()
    expect(decode).toHaveBeenLastCalledWith('c')
    finish('c')
    await Promise.resolve()
    expect(present.mock.calls.map((c) => c[1])).toEqual(['a', 'c'])
  })
  it.each([null, 'live'] as const)('cannot revive stale content after %s', async (clear) => {
    const { submit, finish, present } = setup()
    submit({ ...crop, jpeg: 'old' })
    submit(clear)
    submit({ ...crop, jpeg: 'new' })
    finish('old')
    await Promise.resolve()
    expect(present.mock.calls).toEqual([[clear]])
    finish('new')
    await Promise.resolve()
    expect(present).toHaveBeenLastCalledWith(expect.objectContaining({ jpeg: 'new' }), 'new')
  })
})
