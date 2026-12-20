// @vitest-environment jsdom
/** The notification settings row follows the accepted Host value, gates on browser permission, and reports failed writes. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { NotifyRow, type NotifyRowKind } from '../src/client/NotifyRow.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)
type Props = Parameters<typeof NotifyRow>[0]

const COPY = {
  completion: { title: en['settings.notify.title'], description: en['settings.notify.description'] },
  attention: { title: en['settings.notify.attention.title'], description: en['settings.notify.attention.description'] },
  failure: { title: en['settings.notify.failure.title'], description: en['settings.notify.failure.description'] },
} as const

/** Sentinel for a browser without the Notification API, distinct from an omitted option. */
const UNSUPPORTED = Symbol('unsupported')

function fixture(
  kind: NotifyRowKind,
  options: {
    enabled?: boolean
    /** Current permission, or {@link UNSUPPORTED} on a platform without Notification. */
    permission?: NotificationPermission | typeof UNSUPPORTED
    /** What the browser answers to a permission request; defaults to granting. */
    requestResult?: NotificationPermission | undefined
  } = {},
) {
  let enabled = options.enabled ?? true
  const current = options.permission === UNSUPPORTED ? undefined : options.permission ?? 'granted'
  const listeners = new Set<() => void>()
  const source = {
    getSnapshot: () => enabled,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const setNotifyEnabled = vi.fn(async (next: boolean) => {
    enabled = next
    for (const listener of listeners) listener()
  })
  const permission = vi.fn(() => current)
  const requestPermission = vi.fn(async () => options.requestResult ?? 'granted')
  const props = {
    useNotifyEnabled: bindSnapshotSelector(source),
    kind,
    setNotifyEnabled,
    permission,
    requestPermission,
    t: makeTranslate(en),
  } as Props
  return { props, setNotifyEnabled, permission, requestPermission }
}

it.each([
  ['completion', COPY.completion, 'settings-notify-completion'],
  ['attention', COPY.attention, 'settings-notify-attention'],
  ['failure', COPY.failure, 'settings-notify-failure'],
] as const)('renders the %s row with its own copy and test id', (kind, copy, testId) => {
  const { props } = fixture(kind)
  render(<NotifyRow {...props} />)
  const toggle = screen.getByRole('switch', { name: copy.title })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(document.getElementById(toggle.getAttribute('aria-describedby') ?? '')?.textContent).toBe(copy.description)
  expect(screen.getByTestId(testId)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('writes a toggle off without asking for permission', async () => {
  const { props, setNotifyEnabled, requestPermission } = fixture('attention')
  render(<NotifyRow {...props} />)
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => { expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false') })
  expect(setNotifyEnabled).toHaveBeenCalledWith(false)
  expect(requestPermission).not.toHaveBeenCalled()
})

it('asks for permission before enabling, and leaves the switch unchanged when it is not granted', async () => {
  const { props, setNotifyEnabled, requestPermission } = fixture('failure', { enabled: false, permission: 'prompt' as NotificationPermission })
  requestPermission.mockResolvedValueOnce('denied')
  render(<NotifyRow {...props} />)
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['notify.denied']) })
  expect(setNotifyEnabled).not.toHaveBeenCalled()
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
  expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true)
})

it('enables after the user grants permission', async () => {
  const { props, setNotifyEnabled } = fixture('completion', {
    enabled: false, permission: 'prompt' as NotificationPermission, requestResult: 'granted' as NotificationPermission,
  })
  render(<NotifyRow {...props} />)
  fireEvent.click(screen.getByRole('switch'))
  await waitFor(() => { expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true') })
  expect(setNotifyEnabled).toHaveBeenCalledWith(true)
})

it('disables the switch and explains when the browser cannot notify', () => {
  const { props } = fixture('attention', { permission: UNSUPPORTED })
  render(<NotifyRow {...props} />)
  expect(screen.getByRole('alert').textContent).toBe(en['notify.unsupported'])
  expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true)
})

it('keeps the accepted value and reports a failed write', async () => {
  const { props, setNotifyEnabled } = fixture('attention')
  setNotifyEnabled.mockRejectedValueOnce(new Error('Disconnected'))
  render(<NotifyRow {...props} />)
  fireEvent.click(screen.getByRole('switch'))
  expect((await screen.findByRole('alert')).textContent).toBe(en['settings.notify.error'])
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
})
