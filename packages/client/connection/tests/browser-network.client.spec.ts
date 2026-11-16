import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installConnection,
  type ConnectionGenerationSource,
  type ConnectionHandle,
} from '../src/client/index.ts'

const contexts = new Set<Context>()

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await Promise.all([...contexts].map(async ctx => ctx.fiber.dispose()))
  contexts.clear()
})

function mount(
  networkInfo: EventTarget & { type?: string; effectiveType?: string; rtt?: number; downlink?: number },
  documentTarget = Object.assign(new EventTarget(), { visibilityState: 'visible' }),
): ConnectionHandle {
  const windowTarget = Object.assign(new EventTarget(), {
    navigator: { onLine: true, connection: networkInfo },
    document: documentTarget,
  })
  vi.stubGlobal('window', windowTarget)
  const ctx = new Context()
  contexts.add(ctx)
  installConnection(ctx, {
    location: { hostname: 'harness.example' },
    transport: { rpc: { call: vi.fn<ConnectionHandle['rpc']['call']>() } },
  })
  const connection = ctx.get('connection') as ConnectionHandle | undefined
  if (connection === undefined) throw new Error('plugin did not provide Connection')
  return connection
}

function source(started: ReturnType<typeof vi.fn<() => void>>): ConnectionGenerationSource {
  return (signal, ready) => {
    started()
    ready({ home: '/home/remote' })
    return new Promise<void>((resolve) => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }
}

async function start(connection: ConnectionHandle, started: ReturnType<typeof vi.fn<() => void>>) {
  const reconnected = vi.fn<() => void>()
  const probed = vi.fn<() => void>()
  const loop = connection.start(
    { onReconnectRequested: reconnected, onProbeRequested: probed },
    { backoffBaseMs: 1, backoffFactor: 1, backoffMaxMs: 1, generationReadyTimeoutMs: 100 },
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(started).toHaveBeenCalledTimes(1)
  return { loop, reconnected, probed }
}

describe('browser network changes', () => {
  it('does not reconnect when only the RTT estimate changes', async () => {
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected, probed } = await start(connection, started)

    info.rtt = 650
    info.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(reconnected).not.toHaveBeenCalled()
    expect(probed).not.toHaveBeenCalled()
    expect(started).toHaveBeenCalledTimes(1)
    loop.stop()
  })

  it('probes an effective-type quality change without hard reconnecting', async () => {
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected, probed } = await start(connection, started)

    info.effectiveType = '3g'
    info.dispatchEvent(new Event('change'))
    info.rtt = 650
    info.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(probed).toHaveBeenCalledTimes(1)
    expect(reconnected).not.toHaveBeenCalled()
    expect(started).toHaveBeenCalledTimes(1)
    loop.stop()
  })

  it('debounces a real carrier-type change into exactly one reconnect', async () => {
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected, probed } = await start(connection, started)

    info.type = 'cellular'
    info.dispatchEvent(new Event('change'))
    info.rtt = 650
    info.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(probed).not.toHaveBeenCalled()
    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(started).toHaveBeenCalledTimes(2)
    loop.stop()
  })

  it('cancels a pre-suspend switch timer when foreground lifecycle events arrive', async () => {
    vi.useFakeTimers()
    const documentTarget = Object.assign(new EventTarget(), { visibilityState: 'visible' })
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info, documentTarget)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected } = await start(connection, started)

    info.type = 'cellular'
    info.dispatchEvent(new Event('change'))
    // Gateway's foreground owner performs an immediate recovery of its own.
    documentTarget.addEventListener('visibilitychange', () => { connection.reconnect() })
    documentTarget.dispatchEvent(new Event('visibilitychange'))
    const windowTarget = globalThis.window
    windowTarget.dispatchEvent(new Event('pageshow'))
    windowTarget.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(started).toHaveBeenCalledTimes(2)
    loop.stop()
  })

  it('keeps a real switch when lifecycle rereads start no newer recovery', async () => {
    vi.useFakeTimers()
    const documentTarget = Object.assign(new EventTarget(), { visibilityState: 'visible' })
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info, documentTarget)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected } = await start(connection, started)

    info.type = 'cellular'
    info.dispatchEvent(new Event('change'))
    globalThis.window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(started).toHaveBeenCalledTimes(2)
    loop.stop()
  })

  it('invalidates a pending switch after an offline to online recovery', async () => {
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected } = await start(connection, started)

    info.type = 'cellular'
    info.dispatchEvent(new Event('change'))
    Object.assign(globalThis.window.navigator, { onLine: false })
    globalThis.window.dispatchEvent(new Event('offline'))
    Object.assign(globalThis.window.navigator, { onLine: true })
    globalThis.window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(started).toHaveBeenCalledTimes(2)
    loop.stop()
  })

  it('uses a health probe rather than a hard reconnect when carrier type is unavailable', async () => {
    vi.useFakeTimers()
    const info = new EventTarget() as EventTarget & { type?: string; effectiveType?: string; rtt?: number }
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected, probed } = await start(connection, started)

    info.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(probed).toHaveBeenCalledTimes(1)
    expect(reconnected).not.toHaveBeenCalled()
    expect(started).toHaveBeenCalledTimes(1)
    loop.stop()
  })

  it('ignores an RTT/downlink-only change even when carrier type is unavailable', async () => {
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { rtt: 50, downlink: 10 }) as EventTarget & {
      type?: string
      effectiveType?: string
      rtt?: number
      downlink?: number
    }
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected, probed } = await start(connection, started)

    info.rtt = 650
    info.downlink = 1
    info.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(1_500)

    expect(probed).not.toHaveBeenCalled()
    expect(reconnected).not.toHaveBeenCalled()
    expect(started).toHaveBeenCalledTimes(1)
    loop.stop()
  })

  it('restarts the debounce when a second real switch arrives inside the window', async () => {
    // A radio transition reports several changes as it re-associates. Only the
    // last one describes the carrier the page will use, so the timer restarts
    // rather than firing for the intermediate state.
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected } = await start(connection, started)

    info.type = 'cellular'
    info.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(1_000)
    // The first timer is still pending; this second change replaces it.
    info.type = 'ethernet'
    info.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(600)

    expect(reconnected).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(started).toHaveBeenCalledTimes(2)
    loop.stop()
  })

  it('does not let an old switch timer interrupt automatic socket-loss recovery', async () => {
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info)
    const started = vi.fn<() => void>()
    const firstLoss = Promise.withResolvers<undefined>()
    let calls = 0
    connection.registerGenerationSource((signal, ready) => {
      calls++
      started()
      ready({ home: '/home/remote' })
      return new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
        if (calls === 1) void firstLoss.promise.then(resolve)
      })
    })
    const { loop, reconnected } = await start(connection, started)

    info.type = 'cellular'
    info.dispatchEvent(new Event('change'))
    firstLoss.resolve(undefined)
    await vi.advanceTimersByTimeAsync(1)
    expect(started).toHaveBeenCalledTimes(2)
    expect(reconnected).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_500)
    expect(started).toHaveBeenCalledTimes(2)
    expect(reconnected).toHaveBeenCalledTimes(1)
    loop.stop()
  })

  it('installs no network watch when the page cannot report network state', async () => {
    // A non-browser composition has no window: nothing to watch, and no
    // handler left behind that could reconnect a loop nobody observes.
    vi.stubGlobal('window', undefined)
    const ctx = new Context()
    contexts.add(ctx)
    installConnection(ctx, {
      location: { hostname: 'harness.example' },
      transport: { rpc: { call: vi.fn<ConnectionHandle['rpc']['call']>() } },
    })
    const connection = ctx.get('connection') as ConnectionHandle | undefined
    if (connection === undefined) throw new Error('plugin did not provide Connection')
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))

    const loop = connection.start({}, { generationReadyTimeoutMs: 100 })
    await vi.waitFor(() => { expect(started).toHaveBeenCalledTimes(1) })
    loop.stop()

    expect(connection.isLoopback).toBe(false)
  })

  it('cancels a pending switch when the connection loop stops', async () => {
    // Stopping the loop withdraws its network watch; a debounce still pending at
    // that moment must not fire afterwards and reconnect a loop nobody owns.
    vi.useFakeTimers()
    const info = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g', rtt: 50 })
    const connection = mount(info)
    const started = vi.fn<() => void>()
    connection.registerGenerationSource(source(started))
    const { loop, reconnected } = await start(connection, started)

    info.type = 'cellular'
    info.dispatchEvent(new Event('change'))
    loop.stop()
    await vi.advanceTimersByTimeAsync(2_000)

    expect(reconnected).not.toHaveBeenCalled()
  })

  it('opens a socket through the installed transport factory', () => {
    // The handle owns the carrier factory, so a caller never reaches the
    // browser WebSocket directly and the shell-provided factory stays in use.
    vi.stubGlobal('window', undefined)
    const opened = vi.fn<() => void>()
    const ctx = new Context()
    contexts.add(ctx)
    installConnection(ctx, {
      location: { hostname: 'harness.example' },
      transport: {
        rpc: { call: vi.fn<ConnectionHandle['rpc']['call']>() },
        streamBaseUrl: 'https://harness.example/',
        createWebSocket: () => {
          opened()
          throw new Error('fixture socket factory reached')
        },
      },
    })
    const connection = ctx.get('connection') as ConnectionHandle | undefined
    if (connection === undefined) throw new Error('plugin did not provide Connection')

    expect(() => connection.openWebSocket('/api/mux')).toThrow('fixture socket factory reached')
    expect(opened).toHaveBeenCalledOnce()
  })
})
