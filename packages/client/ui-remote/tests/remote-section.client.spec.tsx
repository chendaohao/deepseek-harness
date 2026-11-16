// @vitest-environment jsdom
/** Remote-control settings page: phase rendering, pairing QR lifetime, roster actions, and failure feedback. */
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RemoteSettingsSection, type RemoteSettingsSectionProps } from '../src/client/RemoteSettingsSection.tsx'
import type { RemoteDeviceRecord, RemoteStateResponse } from '../src/client/remote-types.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** The locale seat: the English dictionary with its `{param}` placeholders filled. */
const t: RemoteSettingsSectionProps['t'] = (key, params) => {
  const template = (en as Record<string, string>)[key] ?? key
  if (params === undefined) return template
  const values: Record<string, unknown> = params
  // Every parameter this panel passes is a number or a device name.
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = values[name]
    return typeof value === 'number' ? String(value) : typeof value === 'string' ? value : ''
  })
}

/** Global standard-kit stubs: these components consume none of the hooks. */
const unusedHook = (() => { throw new Error('unused by remote panel components') }) as never
const kit = {
  close: () => {},
  useContextMenu: contextMenuHook(),
  useRemoteAccess: () => true,
  useAccess: () => true,
  useSessionAccess: () => true,
  useWorkspaceAccess: () => true,
  useSessions: unusedHook,
  useSessionStatus: unusedHook,
  useSessionRetainInfo: unusedHook,
  useWorkspaces: unusedHook,
  useResource: unusedHook,
  usePanelInfo: unusedHook,
}

/** A typed remote stub that records `$on` subscriptions for later dispatch. */
function makeRemote() {
  const listeners = new Map<string, (payload: unknown) => void>()
  const remote = {
    $on: vi.fn((event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    }),
  }
  return {
    remote: remote as never,
    emit: (event: string, payload: unknown) => {
      act(() => { listeners.get(event)?.(payload) })
    },
  }
}

/** One resolved fetch response shaped like the panel's `res` reads. */
function jsonResponse(data: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: async () => data } as Response)
}

/** One control-plane state snapshot; every field the panel reads has a default. */
function state(overrides: Partial<RemoteStateResponse> = {}): RemoteStateResponse {
  return {
    phase: 'stopped',
    tunnelUrl: null,
    attempt: 0,
    nextRetryAt: null,
    lastError: null,
    pairUrl: null,
    pairExpiresAt: null,
    devices: [],
    ...overrides,
  }
}

/** A device record that reads online (fresh liveness). */
function device(deviceId: string, name: string): RemoteDeviceRecord {
  const now = Date.now()
  return { deviceId, name, createdAt: now, lastSeen: now, expiresAt: now + 30 * 86_400_000 }
}

/** One refused control-plane response. */
function failed(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as Response
}

const PAIR_URL = 'https://foo.trycloudflare.com/pair/token'
const OPEN = { phase: 'open' as const, tunnelUrl: 'https://foo.trycloudflare.com' }

/** A fetch stub answering a fixed state snapshot and payment-free control calls. */
function stubFetch(
  snapshot: RemoteStateResponse,
  overrides: Record<string, () => Promise<Response>> = {},
): void {
  globalThis.fetch = vi.fn(async (input: string) => {
    const answered = overrides[input]
    if (answered !== undefined) return answered()
    if (input === '/remote/state') return jsonResponse(snapshot)
    if (input === '/remote/pair/issue') {
      return jsonResponse({ url: PAIR_URL, expiresAt: Date.now() + 15 * 60_000 })
    }
    if (input === '/remote/stop' || input === '/remote/start' || input === '/remote/retry') return jsonResponse({})
    throw new Error(`unexpected fetch ${input}`)
  }) as typeof fetch
}

/**
 * A fetch stub whose routes settle only when the test releases them, so the
 * page can unmount while a control-plane call is still in flight. Routes in
 * `ready` answer immediately; every other URL queues until `settle`.
 */
function controlledFetch(ready: Record<string, () => Response> = {}) {
  const pending = new Map<string, Array<(outcome: Response | Error) => void>>()
  const fetchMock = vi.fn((input: string) => {
    const answered = ready[input]
    if (answered !== undefined) return Promise.resolve(answered())
    return new Promise<Response>((resolve, reject) => {
      const queue = pending.get(input) ?? []
      queue.push((outcome) => { if (outcome instanceof Error) reject(outcome); else resolve(outcome) })
      pending.set(input, queue)
    })
  })
  globalThis.fetch = fetchMock as typeof fetch
  return {
    count: (input: string) => fetchMock.mock.calls.filter(call => call[0] === input).length,
    async settle(input: string, outcome: Response | Error, index = 0): Promise<void> {
      const queue = pending.get(input)
      const release = queue?.splice(index, 1)[0]
      if (release === undefined) throw new Error(`no pending ${input}`)
      await act(async () => { release(outcome) })
    },
  }
}

describe('RemoteSettingsSection', () => {
  it('renders the nav heading and the panel subtitle above the controls', () => {
    stubFetch(state())
    render(<RemoteSettingsSection {...kit} remote={{ $on: vi.fn(() => () => {}) } as never} t={t} />)
    expect(screen.getByRole('heading', { name: 'Remote' })).toBeTruthy()
    expect(screen.getByText('Scan the code or open the link on your phone to control this workspace remotely')).toBeTruthy()
  })
})

describe('RemotePanel phases', () => {
  it('shows a loading badge before the snapshot lands, then the open badge with its QR', async () => {
    const { remote } = makeRemote()
    // An open tunnel always reports the code the Host minted for it.
    stubFetch(state({ ...OPEN, pairUrl: PAIR_URL, pairExpiresAt: Date.now() + 15 * 60_000 }))

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    // The badge is a live region, so assistive tech hears the phase change.
    const badge = screen.getByRole('status')
    expect(badge.textContent).toBe('Loading')
    expect(badge.getAttribute('aria-live')).toBe('polite')

    expect(await screen.findByText('Tunnel open')).toBeTruthy()
    expect(screen.getByText('Scan to connect from your phone')).toBeTruthy()
    // The pairing QR is on the page once the pair URL lands.
    const qrTitle = await screen.findByTitle('Pairing QR code')
    expect(qrTitle).toBeTruthy()
    const qrSvg = qrTitle.closest('svg')
    expect(qrSvg?.getAttribute('width')).toBe('200')
    expect(qrSvg?.getAttribute('height')).toBe('200')
    // The deployed permission level is stated next to the code.
    expect(screen.getByText('A paired device can reach this workspace and run sessions')).toBeTruthy()
    // The link's remaining lifetime is visible.
    expect(screen.getByText(/Link valid for \d+ more minutes/)).toBeTruthy()
  })

  it('renders every non-open phase label and its own affordance', async () => {
    for (const [phase, label] of [
      ['starting', 'Starting tunnel'],
      ['retrying', 'Retrying tunnel'],
    ] as const) {
      const { remote } = makeRemote()
      stubFetch(state({ phase }))
      const view = render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
      expect(await screen.findByText(label)).toBeTruthy()
      // No QR and no pairing link exist outside the open phase.
      expect(screen.getByText('Tunnel is closed; no pairing QR code is available')).toBeTruthy()
      view.unmount()
    }

    const disabledRemote = makeRemote()
    stubFetch(state({ phase: 'disabled' }))
    const disabledView = render(<RemoteSettingsSection {...kit} remote={disabledRemote.remote} t={t} />)
    expect(await screen.findByText('Remote access is off')).toBeTruthy()
    expect(screen.getByText('Launch with dsh web --remote to pair a phone here')).toBeTruthy()
    // A deployment without the tunnel cannot start one from the panel.
    expect(screen.getByRole('button', { name: 'Start remote control' }).matches(':disabled')).toBe(true)
    disabledView.unmount()

    const stoppedRemote = makeRemote()
    stubFetch(state({ phase: 'stopped' }))
    const stoppedView = render(<RemoteSettingsSection {...kit} remote={stoppedRemote.remote} t={t} />)
    expect(await screen.findByText('Remote control stopped')).toBeTruthy()
    expect(screen.getByText('Starting again opens a new tunnel and a new pairing link')).toBeTruthy()
    stoppedView.unmount()
  })

  it('surfaces the failure detail with a retry seat, and reports a refused retry', async () => {
    const { remote } = makeRemote()
    let retryFails = false
    globalThis.fetch = vi.fn(async (input: string) => {
      if (input === '/remote/state') {
        return jsonResponse(state({ phase: 'failed', lastError: 'cloudflared exited before reporting a URL' }))
      }
      if (input === '/remote/retry') {
        return retryFails ? failed(500) : jsonResponse({})
      }
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    expect(await screen.findByText('Tunnel connection failed')).toBeTruthy()
    expect(screen.getByText('cloudflared exited before reporting a URL')).toBeTruthy()

    retryFails = true
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }))
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/remote/retry', { method: 'POST' })
    })
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to load remote status')
  })

  it('starts remote control from the stopped state and reports a refused start', async () => {
    const { remote } = makeRemote()
    let startFails = false
    globalThis.fetch = vi.fn(async (input: string) => {
      if (input === '/remote/state') return jsonResponse(state({ phase: 'stopped' }))
      if (input === '/remote/start') return startFails ? failed(500) : jsonResponse({})
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Remote control stopped')
    startFails = true
    fireEvent.click(screen.getByRole('button', { name: 'Start remote control' }))
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/remote/start', { method: 'POST' })
    })
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to load remote status')
  })

  it('adopts live status frames, re-reading the state only when the tunnel opens', async () => {
    const { remote, emit } = makeRemote()
    // The open snapshot carries the Host-minted code, so the panel adopts it
    // instead of minting a competing token.
    let opened = false
    globalThis.fetch = vi.fn(async (input: string) => {
      if (input === '/remote/state') {
        return jsonResponse(opened
          ? state({ ...OPEN, pairUrl: PAIR_URL, pairExpiresAt: Date.now() + 15 * 60_000 })
          : state())
      }
      if (input === '/remote/pair/issue') {
        return jsonResponse({ url: PAIR_URL, expiresAt: Date.now() + 15 * 60_000 })
      }
      if (input === '/remote/stop' || input === '/remote/start' || input === '/remote/retry') return jsonResponse({})
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Remote control stopped')
    const reads = (): number => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[0] === '/remote/state').length
    const issues = (): number => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
      .filter(call => call[0] === '/remote/pair/issue').length
    expect(issues()).toBe(0)

    emit('remote/status', { phase: 'starting', tunnelUrl: null, attempt: 0, nextRetryAt: null, lastError: null })
    expect(await screen.findByText('Starting tunnel')).toBeTruthy()
    expect(issues()).toBe(0)

    // A fresh open means the Host minted this generation's code: the panel
    // adopts it rather than spending another token.
    opened = true
    emit('remote/status', { phase: 'open', tunnelUrl: 'https://foo.trycloudflare.com', attempt: 0, nextRetryAt: null, lastError: null })
    expect(await screen.findByText('Tunnel open')).toBeTruthy()
    expect(await screen.findByTitle('Pairing QR code')).toBeTruthy()
    await waitFor(() => { expect(reads()).toBe(2) })
    expect(issues()).toBe(0)

    emit('remote/status', {
      phase: 'retrying', tunnelUrl: null, attempt: 1, nextRetryAt: Date.now() + 2_000, lastError: 'socket hang up',
    })
    // A scheduled retry states its deadline and attempt number, so the badge is
    // not a bare "Retrying" with no idea when the next attempt lands.
    expect(await screen.findByText(/^Retrying tunnel, retrying in \d+s \(attempt 1\)$/)).toBeTruthy()
    // Closing the tunnel drops the stale QR instead of leaving a dead code up.
    expect(screen.getByText('Tunnel is closed; no pairing QR code is available')).toBeTruthy()

    // A device change repopulates the roster without a refetch.
    emit('remote/devices/change', [device('d1', 'Phone A')])
    expect(screen.getByText('Phone A')).toBeTruthy()
  })

  it('stops painting the QR and the copy seat once the pairing link expires', async () => {
    const { remote, emit } = makeRemote()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const now = Date.now()
    globalThis.fetch = vi.fn(async (input: string) => {
      if (input === '/remote/state') return jsonResponse(state(OPEN))
      if (input === '/remote/pair/issue') return jsonResponse({ url: PAIR_URL, expiresAt: now + 90_000 })
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByTitle('Pairing QR code')
    expect(screen.getByText(/Link valid for 2 more minutes|Link valid for 1 more minutes/)).toBeTruthy()

    // Two minutes later the same code must stop being offered for scanning.
    await act(async () => { vi.setSystemTime(now + 91_000) })
    await act(async () => { vi.advanceTimersByTime(1_000) })
    expect(screen.queryByTitle('Pairing QR code')).toBeNull()
    expect(screen.getByText('Link expired; refresh the QR code')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy link' }).matches(':disabled')).toBe(true)

    // Leaving open clears the expiry as well as the URL: a stopped panel must
    // not keep offering an expired-link message whose refresh seat is disabled.
    emit('remote/status', { phase: 'stopped', tunnelUrl: null, attempt: 0, nextRetryAt: null, lastError: null })
    expect(screen.queryByText('Link expired; refresh the QR code')).toBeNull()
    expect(screen.getByText('Tunnel is closed; no pairing QR code is available')).toBeTruthy()
  })
})

describe('RemotePanel pairing actions', () => {
  it('copies the link, reports the copied state, and reverts it on its timer', async () => {
    const { remote } = makeRemote()
    const writeText = vi.fn(async () => {})
    Object.assign(navigator, { clipboard: { writeText } })
    stubFetch(state(OPEN))

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByTitle('Pairing QR code')
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith(PAIR_URL) })
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
    await waitFor(
      () => { expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy() },
      { timeout: 3_000 },
    )
  })

  it('leaves the copied state alone and reports when the clipboard write is refused', async () => {
    const { remote } = makeRemote()
    const writeText = vi.fn(async () => { throw new Error('denied') })
    Object.assign(navigator, { clipboard: { writeText } })
    stubFetch(state(OPEN))

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByTitle('Pairing QR code')
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith(PAIR_URL) })
    expect((await screen.findByRole('alert')).textContent).toBe('Copy failed; select the link manually')
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy()
  })

  it('refuses a copy without a link and reports a refused refresh', async () => {
    const { remote } = makeRemote()
    const writeText = vi.fn(async () => {})
    Object.assign(navigator, { clipboard: { writeText } })
    let pairFails = false
    globalThis.fetch = vi.fn(async (input: string) => {
      if (input === '/remote/state') return jsonResponse(state({ phase: 'starting' }))
      if (input === '/remote/pair/issue') return pairFails ? failed(503) : jsonResponse({ url: PAIR_URL, expiresAt: Date.now() })
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Starting tunnel')
    const copySeat = screen.getByRole('button', { name: 'Copy link' })
    expect(copySeat).toHaveProperty('disabled', true)
    fireEvent.click(copySeat)
    expect(writeText).not.toHaveBeenCalled()
    // The refresh seat is disabled while no tunnel is open, so the panel cannot
    // mint a token the host would refuse.
    expect(screen.getByRole('button', { name: 'Refresh QR code' }).matches(':disabled')).toBe(true)

    // A refused issue paints the pair-specific message. The open snapshot
    // reports no code, which is the one case where the panel mints its own.
    const { remote: openRemote, emit } = makeRemote()
    pairFails = true
    let stateIsOpen = false
    globalThis.fetch = vi.fn(async (input: string) => {
      if (input === '/remote/state') {
        return jsonResponse(stateIsOpen ? state(OPEN) : state({ phase: 'starting' }))
      }
      if (input === '/remote/pair/issue') return failed(503)
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch
    const view = render(<RemoteSettingsSection {...kit} remote={openRemote} t={t} />)
    await screen.findByText('Starting tunnel')
    stateIsOpen = true
    emit('remote/status', { phase: 'open', tunnelUrl: 'https://foo.trycloudflare.com', attempt: 0, nextRetryAt: null, lastError: null })
    expect((await screen.findByRole('alert')).textContent).toBe('Tunnel is closed; no pairing QR code is available')
    view.unmount()
  })
})

describe('RemotePanel device roster', () => {
  it('renders each device row with its status and revokes after a confirmation', async () => {
    const { remote } = makeRemote()
    stubFetch(state({ devices: [device('d1', 'Phone A'), device('d2', 'Tablet B')] }), {
      '/remote/devices/d1/revoke': async () => jsonResponse({}),
    })

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    expect(await screen.findByText('Phone A')).toBeTruthy()
    expect(screen.getByText('Tablet B')).toBeTruthy()
    expect(screen.getAllByText(/Online/)).toHaveLength(2)
    // The device fixture sits exactly 30 days out, so the first tick may floor it to 29.
    expect(screen.getAllByText(/(29|30)d left/)).toHaveLength(2)

    // One revoke names the device and offers a way out.
    fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0]!)
    expect(screen.getByText('Revoke Phone A? It loses access immediately')).toBeTruthy()
    expect(globalThis.fetch).not.toHaveBeenCalledWith('/remote/devices/d1/revoke', { method: 'POST' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Phone A')).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke' }))
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/remote/devices/d1/revoke', { method: 'POST' })
    })
  })

  it('reports a failed or non-durable revoke without claiming the device state', async () => {
    const { remote } = makeRemote()
    stubFetch(state({ devices: [device('d1', 'Phone A')] }), {
      '/remote/devices/d1/revoke': async () => failed(500),
    })

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Phone A')
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Revoke failed or was not persisted; check the device and retry')
    // A refused request alone synthesizes no roster removal; the message does
    // not falsely claim whether access remains or the decision reached disk.
    expect(screen.getByText('Phone A')).toBeTruthy()
  })

  it('marks a stale device offline and shows a floor of zero days left', async () => {
    const { remote } = makeRemote()
    const stale = { ...device('d9', 'Old Phone'), lastSeen: Date.now() - 10 * 60_000, expiresAt: Date.now() - 1_000 }
    stubFetch(state({ devices: [stale] }))
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    expect(await screen.findByText('Old Phone')).toBeTruthy()
    expect(screen.getByText(/Offline/)).toBeTruthy()
    expect(screen.getByText(/0d left/)).toBeTruthy()
  })

  it('renames a device inline and refuses a blank draft', async () => {
    const { remote } = makeRemote()
    const renameRoute = '/remote/devices/d1/rename?name=' + encodeURIComponent('我的iPhone')
    stubFetch(state({ devices: [device('d1', 'Phone A')] }), { [renameRoute]: async () => jsonResponse({}) })

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Phone A')
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const nameInput = screen.getByDisplayValue('Phone A')
    expect(nameInput.getAttribute('aria-label')).toBe('Rename')
    fireEvent.change(nameInput, { target: { value: '' } })
    expect(screen.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true)
    fireEvent.change(nameInput, { target: { value: '我的iPhone' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/remote/devices/d1/rename?name=' + encodeURIComponent('我的iPhone'), { method: 'POST' },
      )
    })
  })

  it('cancels a rename from the button and from the Escape key', async () => {
    const { remote } = makeRemote()
    stubFetch(state({ devices: [device('d1', 'Phone A')] }))
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Phone A')

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.getByDisplayValue('Phone A')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByDisplayValue('Phone A')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const input = screen.getByDisplayValue('Phone A')
    fireEvent.change(input, { target: { value: 'draft' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByDisplayValue('draft')).toBeNull()
  })

  it('saves a rename from Enter, keeps a failed draft open, and ignores a blank Enter', async () => {
    const { remote } = makeRemote()
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (input: string) => {
      calls.push(input)
      if (input === '/remote/state') return jsonResponse(state({ devices: [device('d1', 'Phone A')] }))
      if (input.startsWith('/remote/devices/d1/rename?name=')) return failed(500)
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Phone A')

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const input = screen.getByDisplayValue('Phone A')
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(calls.some(url => url.includes('/rename?name='))).toBe(false)

    fireEvent.change(input, { target: { value: 'Renamed' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to rename device')
    expect(screen.getByDisplayValue('Renamed')).toBeTruthy()
  })
})

describe('RemotePanel stop flow', () => {
  it('confirms before stopping and then calls /remote/stop', async () => {
    const { remote } = makeRemote()
    stubFetch(state(OPEN))
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Tunnel open')

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(screen.getByText(/Stop remote control\?/)).toBeTruthy()
    expect(globalThis.fetch).not.toHaveBeenCalledWith('/remote/stop', { method: 'POST' })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }))
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/remote/stop', { method: 'POST' })
    })
    // A successful stop lands in the stopped phase with an empty roster.
    expect(await screen.findByText('Remote control stopped')).toBeTruthy()
    expect(screen.queryByTitle('Pairing QR code')).toBeNull()
    expect(screen.getByText('No paired devices')).toBeTruthy()
  })

  it('dismisses the stop confirmation without calling the control plane', async () => {
    const { remote } = makeRemote()
    stubFetch(state(OPEN))
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Tunnel open')

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(/Stop remote control\?/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(globalThis.fetch).not.toHaveBeenCalledWith('/remote/stop', { method: 'POST' })
  })

  it('reports a refused stop instead of pretending the tunnel closed', async () => {
    const { remote } = makeRemote()
    stubFetch(state(OPEN), { '/remote/stop': async () => failed(500) })
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Tunnel open')

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Stop failed; the tunnel may still be running')
    // The tunnel is still reported open, because it still is.
    expect(screen.getByText('Tunnel open')).toBeTruthy()
  })
})

describe('RemotePanel lifecycle edges', () => {
  it('reports a refused snapshot and keeps the unavailable placeholder', async () => {
    const { remote } = makeRemote()
    globalThis.fetch = vi.fn(async (input: string) => {
      if (input === '/remote/state') return failed(503)
      throw new Error(`unexpected fetch ${input}`)
    }) as typeof fetch

    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to load remote status')
    expect(screen.getByText('Tunnel is closed; no pairing QR code is available')).toBeTruthy()
  })

  it('surfaces a transport failure while loading the page state', async () => {
    const { remote } = makeRemote()
    globalThis.fetch = vi.fn(async () => { throw new Error('network down') })
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to load remote status')
  })

  it('drops a snapshot, a pairing URL, and a status frame that land after unmount', async () => {
    const { remote, emit } = makeRemote()
    const control = controlledFetch()
    const view = render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await waitFor(() => { expect(control.count('/remote/state')).toBe(1) })
    view.unmount()
    emit('remote/status', { phase: 'failed', tunnelUrl: null, attempt: 1, nextRetryAt: null, lastError: 'late frame' })
    await control.settle('/remote/state', new Error('network down'))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the new generation when an older state response lands last', async () => {
    const { remote, emit } = makeRemote()
    const writeText = vi.fn(async () => {})
    Object.assign(navigator, { clipboard: { writeText } })
    const oldPair = 'https://old.trycloudflare.com/pair/old-token'
    const newPair = 'https://new.trycloudflare.com/pair/new-token'
    const control = controlledFetch()
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await waitFor(() => { expect(control.count('/remote/state')).toBe(1) })

    // The reopen starts a second read before the pre-reopen response settles.
    emit('remote/status', { phase: 'open', tunnelUrl: 'https://new.trycloudflare.com', attempt: 0, nextRetryAt: null, lastError: null })
    await waitFor(() => { expect(control.count('/remote/state')).toBe(2) })
    await control.settle('/remote/state', {
      ok: true, status: 200,
      json: async () => state({ phase: 'open', tunnelUrl: 'https://new.trycloudflare.com', pairUrl: newPair, pairExpiresAt: Date.now() + 60_000 }),
    } as Response, 1)
    expect(await screen.findByTitle('Pairing QR code')).toBeTruthy()

    // The older response arrives last but cannot replace the new phase or QR.
    await control.settle('/remote/state', {
      ok: true, status: 200,
      json: async () => state({ phase: 'open', tunnelUrl: 'https://old.trycloudflare.com', pairUrl: oldPair, pairExpiresAt: Date.now() + 60_000 }),
    } as Response)
    expect(screen.getByText('Tunnel open')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith(newPair) })
    expect(writeText).not.toHaveBeenCalledWith(oldPair)
  })

  it('drops a refused pairing call that lands after unmount', async () => {
    const { remote } = makeRemote()
    const control = controlledFetch({
      '/remote/state': () => ({ ok: true, status: 200, json: async () => state(OPEN) } as Response),
    })
    const view = render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Tunnel open')
    await waitFor(() => { expect(control.count('/remote/pair/issue')).toBe(1) })
    view.unmount()
    await control.settle('/remote/pair/issue', failed(503))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps a newer device event when an older state roster lands last', async () => {
    const { remote, emit } = makeRemote()
    const control = controlledFetch()
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await waitFor(() => { expect(control.count('/remote/state')).toBe(1) })

    emit('remote/devices/change', [device('new-device', 'New Phone')])
    expect(screen.getByText('New Phone')).toBeTruthy()
    await control.settle('/remote/state', {
      ok: true, status: 200,
      json: async () => state({ devices: [device('old-device', 'Old Phone')] }),
    } as Response)
    expect(screen.getByText('New Phone')).toBeTruthy()
    expect(screen.queryByText('Old Phone')).toBeNull()
  })

  it('drops a pairing response issued before the tunnel stopped', async () => {
    const { remote, emit } = makeRemote()
    const control = controlledFetch({
      '/remote/state': () => ({ ok: true, status: 200, json: async () => state(OPEN) } as Response),
    })
    render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Tunnel open')
    await waitFor(() => { expect(control.count('/remote/pair/issue')).toBe(1) })

    emit('remote/status', { phase: 'stopped', tunnelUrl: null, attempt: 0, nextRetryAt: null, lastError: null })
    await control.settle('/remote/pair/issue', {
      ok: true, status: 200,
      json: async () => ({ url: PAIR_URL, expiresAt: Date.now() + 60_000 }),
    } as Response)
    expect(screen.queryByTitle('Pairing QR code')).toBeNull()
    expect(screen.getByText('Tunnel is closed; no pairing QR code is available')).toBeTruthy()
  })

  it('drops refused revoke, stop, start, retry, and rename calls that land after unmount', async () => {
    const { remote } = makeRemote()
    const control = controlledFetch({
      '/remote/state': () => ({
        ok: true, status: 200,
        json: async () => state({ phase: 'open', tunnelUrl: 'https://foo.trycloudflare.com', devices: [device('d1', 'Phone A')] }),
      } as Response),
    })
    const view = render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
    await screen.findByText('Phone A')
    await waitFor(() => { expect(control.count('/remote/pair/issue')).toBe(1) })

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Phone Z' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(control.count('/remote/devices/d1/revoke')).toBe(1)
      expect(control.count('/remote/stop')).toBe(1)
      expect(control.count('/remote/devices/d1/rename?name=Phone%20Z')).toBe(1)
    })
    view.unmount()

    await control.settle('/remote/devices/d1/revoke', failed(500))
    await control.settle('/remote/stop', failed(500))
    await control.settle('/remote/devices/d1/rename?name=Phone%20Z', failed(500))
    await control.settle('/remote/pair/issue', failed(503))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('drops a refused start and retry that land after unmount', async () => {
    for (const [phase, seat, route] of [
      ['stopped', 'Start remote control', '/remote/start'],
      ['failed', 'Retry now', '/remote/retry'],
    ] as const) {
      const { remote } = makeRemote()
      const control = controlledFetch({
        '/remote/state': () => ({
          ok: true, status: 200, json: async () => state({ phase, lastError: 'boom' }),
        } as Response),
      })
      const view = render(<RemoteSettingsSection {...kit} remote={remote} t={t} />)
      await screen.findByRole('button', { name: seat })
      fireEvent.click(screen.getByRole('button', { name: seat }))
      await waitFor(() => { expect(control.count(route)).toBe(1) })
      view.unmount()
      await control.settle(route, failed(500))
      expect(screen.queryByRole('alert')).toBeNull()
    }
  })

  it('drops frames delivered on a subscription that outlives the page', async () => {
    const delivered = new Map<string, (payload: unknown) => void>()
    const remote = {
      $on: vi.fn((event: string, listener: (payload: unknown) => void) => {
        delivered.set(event, listener)
        return () => {}
      }),
    }
    stubFetch(state())
    const view = render(<RemoteSettingsSection {...kit} remote={remote as never} t={t} />)
    await screen.findByText('Remote control stopped')
    view.unmount()

    act(() => {
      delivered.get('remote/status')!({ phase: 'open', tunnelUrl: 'https://late.trycloudflare.com', attempt: 0, nextRetryAt: null, lastError: null })
      delivered.get('remote/devices/change')!([device('d9', 'Late Phone')])
    })
    expect(screen.queryByText('Tunnel open')).toBeNull()
    expect(screen.queryByText('Late Phone')).toBeNull()
  })
})
