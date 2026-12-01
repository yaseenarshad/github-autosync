import { describe, expect, it, vi } from 'vitest'
import { createQuitGuard } from './quitGuard'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0))

describe('createQuitGuard (D62)', () => {
  it('flushes and exits when confirmation resolves true', async () => {
    const dialog = deferred<boolean>()
    const confirm = vi.fn(() => dialog.promise)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, flushAndExit })

    guard.requestQuit()
    expect(guard.isQuitting()).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(flushAndExit).not.toHaveBeenCalled()

    dialog.resolve(true)
    await flushMicrotasks()

    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)

    // Subsequent quit requests are ignored once quitting has started.
    guard.requestQuit()
    guard.requestQuit(true)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })

  it('keeps running when confirmation resolves false, and asks again on the next quit', async () => {
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, flushAndExit })

    guard.requestQuit()
    await flushMicrotasks()

    expect(guard.isQuitting()).toBe(false)
    expect(flushAndExit).not.toHaveBeenCalled()

    guard.requestQuit()
    await flushMicrotasks()

    expect(confirm).toHaveBeenCalledTimes(2)
    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })

  it('calls onAlreadyConfirming instead of stacking dialogs on duplicate quit requests', async () => {
    const dialog = deferred<boolean>()
    const confirm = vi.fn(() => dialog.promise)
    const onAlreadyConfirming = vi.fn()
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, onAlreadyConfirming, flushAndExit })

    guard.requestQuit()
    guard.requestQuit()
    guard.requestQuit()

    expect(confirm).toHaveBeenCalledTimes(1)
    expect(onAlreadyConfirming).toHaveBeenCalledTimes(2)
    expect(flushAndExit).not.toHaveBeenCalled()

    dialog.resolve(false)
    await flushMicrotasks()
    expect(guard.isQuitting()).toBe(false)
  })

  it('resets state cleanly when confirm() rejects or throws synchronously', async () => {
    const confirm = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('dialog failed'))
      .mockImplementationOnce(() => {
        throw new Error('sync dialog error')
      })
      .mockResolvedValueOnce(true)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, flushAndExit })

    guard.requestQuit()
    await flushMicrotasks()
    expect(guard.isQuitting()).toBe(false)
    expect(flushAndExit).not.toHaveBeenCalled()

    guard.requestQuit()
    await flushMicrotasks()
    expect(guard.isQuitting()).toBe(false)
    expect(flushAndExit).not.toHaveBeenCalled()

    guard.requestQuit()
    await flushMicrotasks()
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })

  it('skips the dialog when shouldConfirm() returns false', () => {
    const confirm = vi.fn(async () => false)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => false, confirm, flushAndExit })

    guard.requestQuit()

    expect(confirm).not.toHaveBeenCalled()
    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })

  it('bypasses the dialog when markShutdown() fired within the 10 s window', () => {
    let time = 1_000
    const confirm = vi.fn(async () => false)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, flushAndExit, now: () => time })

    guard.markShutdown()
    time = 11_000 // exact 10 000 ms boundary
    guard.requestQuit()

    expect(confirm).not.toHaveBeenCalled()
    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })

  it('still confirms after the 10 s shutdown window expires', async () => {
    let time = 1_000
    const confirm = vi.fn(async () => false)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, flushAndExit, now: () => time })

    guard.markShutdown()
    time = 11_001 // past the 10 000 ms window
    guard.requestQuit()
    await flushMicrotasks()

    expect(confirm).toHaveBeenCalledTimes(1)
    expect(guard.isQuitting()).toBe(false)
    expect(flushAndExit).not.toHaveBeenCalled()
  })

  it('immediately flushes and exits if markShutdown() fires while a dialog is open', async () => {
    const dialog = deferred<boolean>()
    const confirm = vi.fn(() => dialog.promise)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, flushAndExit })

    guard.requestQuit()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(guard.isQuitting()).toBe(false)

    guard.markShutdown()
    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)

    // Resolving the orphaned dialog later must not double-flush.
    dialog.resolve(true)
    await flushMicrotasks()
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })

  it('bypasses confirmation when requestQuit(true) is called', () => {
    const confirm = vi.fn(async () => false)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => true, confirm, flushAndExit })

    guard.requestQuit(true)

    expect(confirm).not.toHaveBeenCalled()
    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })

  it('flushes once when shouldConfirm flips false mid-dialog or markShutdown fires after quitting', async () => {
    const dialog = deferred<boolean>()
    let ask = true
    const confirm = vi.fn(() => dialog.promise)
    const flushAndExit = vi.fn()
    const guard = createQuitGuard({ shouldConfirm: () => ask, confirm, flushAndExit })

    guard.requestQuit()
    expect(confirm).toHaveBeenCalledTimes(1)

    ask = false
    guard.requestQuit()
    expect(guard.isQuitting()).toBe(true)
    expect(flushAndExit).toHaveBeenCalledTimes(1)

    guard.markShutdown()
    dialog.resolve(true)
    await flushMicrotasks()
    expect(flushAndExit).toHaveBeenCalledTimes(1)
  })
})
