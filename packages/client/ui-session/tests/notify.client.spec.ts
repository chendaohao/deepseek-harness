// @vitest-environment jsdom
/** Session notifier: severity classification, hidden-document edges, merge window, viewed exclusion, switches, and click navigation. */
import { describe, expect, it, vi } from 'vitest'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionPendingInteraction } from '../src/client/index.ts'
import {
  browserNotifyEnvironment, classifyStatusEdge, installCompletionNotifier, type NotifyEnvironment,
} from '../src/client/notify.ts'

interface Posted {
  title: string
  body: string
  tag: string
  silent: boolean
}

interface Harness {
  source: {
    publish(next: SessionStatusSnapshot): void
    snapshot: ObservableSnapshot<SessionStatusSnapshot>
  }
  environment: NotifyEnvironment
  posted: Posted[]
  opened: SessionId[]
  readonly focused: number
  /** Advance the fake clock. */
  advance(ms: number): void
  dispose(): void
}

interface HarnessOptions {
  environment?: Partial<NotifyEnvironment>
  /** Per-trigger switches; defaults to all on. */
  switches?: { completion: boolean; attention: boolean; failure: boolean }
  /** Omit the per-trigger switches so only the completion preference gates notifications. */
  legacy?: boolean
  mergeWindowMs?: number
  isViewed?: (id: SessionId) => boolean
  /** Legacy call shape: no per-trigger switches, only the completion preference. */
  completionEnabled?: boolean
}

const COPY = {
  completed: { title: 'Task finished', body: '{title}' },
  attention: { title: 'Needs your attention', body: '{title}' },
  failed: { title: 'Task failed', body: '{title}' },
}

/** One notifier bench: manual status publication, fake clock, recorded notification surface. */
function harness(options: HarnessOptions = {}): Harness {
  const listeners = new Set<() => void>()
  let snapshot: SessionStatusSnapshot = new Map()
  const observable: ObservableSnapshot<SessionStatusSnapshot> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const posted: Posted[] = []
  const opened: SessionId[] = []
  let focused = 0
  let clock = 0
  const environment: NotifyEnvironment = {
    isHidden: () => true,
    permission: () => 'granted',
    requestPermission: async () => 'granted',
    notify: (title, notification) => {
      posted.push({ title, body: notification.body, tag: notification.tag, silent: notification.silent })
      notification.onClick()
    },
    focus: () => { focused += 1 },
    ...options.environment,
  }
  const dispose = installCompletionNotifier({
    status: observable,
    displayTitle: id => id === SessionId('s1') ? 'My session' : id,
    openSession: (id) => { opened.push(id) },
    title: COPY.completed.title,
    body: COPY.completed.body,
    copy: COPY,
    now: () => clock,
    mergeWindowMs: () => options.mergeWindowMs ?? 60_000,
    ...options.isViewed === undefined ? {} : { isViewed: options.isViewed },
    ...options.legacy === true ? {} : { switches: () => ({ completion: true, attention: true, failure: true, ...options.switches }) },
  }, environment, () => options.completionEnabled ?? true)
  return {
    source: {
      snapshot: observable,
      publish(next) {
        snapshot = next
        for (const listener of listeners) listener()
      },
    },
    environment, posted, opened, get focused() { return focused },
    advance(ms) { clock += ms },
    dispose,
  }
}

interface StatusInput {
  running?: boolean | undefined
  pendingInteraction?: string | undefined
  completionUnread?: boolean
  completionFailed?: boolean
}

/**
 * A pending interaction carrying only the presence the notifier reads. The
 * assembled Client merges domain-specific payloads into the union, so the
 * bare base value is asserted to that union rather than fabricated field by
 * field.
 */
const pending = (key: string, sessionId = SessionId('s1')): SessionPendingInteraction =>
  ({ key, kind: key, sessionId }) as SessionPendingInteraction

const idle = (input: StatusInput = {}): SessionStatus => ({
  running: input.running,
  pendingInteraction: input.pendingInteraction === undefined ? undefined : pending(input.pendingInteraction),
  completionUnread: input.completionUnread ?? false,
  completionFailed: input.completionFailed ?? false,
})

const publish = (h: Harness, next: SessionStatus, id = SessionId('s1')): void => { h.source.publish(new Map([[id, next]])) }

describe('classifyStatusEdge', () => {
  it('raises a pending interaction as the attention trigger even while the Session is idle', () => {
    expect(classifyStatusEdge(idle(), idle({ pendingInteraction: 'approval:1' })))
      .toEqual({ severity: 'strong', trigger: 'attention' })
    expect(classifyStatusEdge(idle({ running: false }), idle({ running: false, pendingInteraction: 'question:1' })))
      .toEqual({ severity: 'strong', trigger: 'attention' })
  })

  it('raises a newly failed completion as the failure trigger', () => {
    expect(classifyStatusEdge(idle(), idle({ completionUnread: true, completionFailed: true })))
      .toEqual({ severity: 'strong', trigger: 'failure' })
  })

  it('raises a normal stop as the weak completion edge', () => {
    expect(classifyStatusEdge(idle({ running: true }), idle({ running: false })))
      .toEqual({ severity: 'weak', trigger: 'completed' })
    expect(classifyStatusEdge(idle({ running: true }), idle({ running: undefined })))
      .toEqual({ severity: 'weak', trigger: 'completed' })
  })

  it('prefers the strong edge when attention and a stop land together', () => {
    expect(classifyStatusEdge(idle({ running: true }), idle({ running: false, pendingInteraction: 'plan-review:1' })))
      .toEqual({ severity: 'strong', trigger: 'attention' })
    expect(classifyStatusEdge(idle({ running: true }), idle({ running: false, completionUnread: true, completionFailed: true })))
      .toEqual({ severity: 'strong', trigger: 'failure' })
  })

  it('does not raise a baseline stop, a still-pending interaction, or an unchanged status', () => {
    expect(classifyStatusEdge(undefined, idle({ running: false }))).toBeUndefined()
    expect(classifyStatusEdge(idle({ pendingInteraction: 'approval:1' }), idle({ pendingInteraction: 'approval:2' }))).toBeUndefined()
    expect(classifyStatusEdge(idle({ completionFailed: true }), idle({ completionFailed: true }))).toBeUndefined()
    expect(classifyStatusEdge(idle({ running: true }), idle({ running: true }))).toBeUndefined()
  })
})

describe('session notifier', () => {
  it('posts a sounding notification when a Session starts awaiting the user while not running', () => {
    const h = harness()
    publish(h, idle({ running: false }))
    publish(h, idle({ running: false, pendingInteraction: 'approval:1' }))
    expect(h.posted).toEqual([{
      title: 'Needs your attention', body: 'My session', tag: `dsh-session-${SessionId('s1')}`, silent: false,
    }])
    expect(h.opened).toEqual([SessionId('s1')])
    expect(h.focused).toBe(1)
    h.dispose()
  })

  it('posts a sounding notification when a Session ends with a failure', () => {
    const h = harness()
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false, completionUnread: true, completionFailed: true }))
    expect(h.posted).toEqual([{ title: 'Task failed', body: 'My session', tag: `dsh-session-${SessionId('s1')}`, silent: false }])
    h.dispose()
  })

  it('posts a silent notification for a normal running-to-stopped edge in a hidden document', () => {
    const h = harness()
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    expect(h.posted).toEqual([{ title: 'Task finished', body: 'My session', tag: `dsh-session-${SessionId('s1')}`, silent: true }])
    h.dispose()
  })

  it('stays silent for a baseline stop without an observed run', () => {
    const h = harness()
    publish(h, idle({ running: false }))
    expect(h.posted).toEqual([])
    h.dispose()
  })

  it('keeps the baseline current while visible and notifies the later hidden edge', () => {
    let hidden = false
    const h = harness({ environment: { isHidden: () => hidden } })
    publish(h, idle({ running: true }))
    expect(h.posted).toEqual([])
    hidden = true
    publish(h, idle({ running: false }))
    expect(h.posted).toHaveLength(1)
    h.dispose()
  })

  it('stays silent while the document is visible even for an attention edge', () => {
    const h = harness({ environment: { isHidden: () => false } })
    publish(h, idle({ pendingInteraction: 'approval:1' }))
    expect(h.posted).toEqual([])
    h.dispose()
  })

  it('stays silent for the Session the visible main view shows, and notifies another', () => {
    const h = harness({ isViewed: id => id === SessionId('viewed') })
    const awaiting = (id: SessionId): SessionStatus => ({ ...idle({ pendingInteraction: 'approval:1' }), pendingInteraction: pending('k', id) })
    h.source.publish(new Map([[SessionId('viewed'), awaiting(SessionId('viewed'))], [SessionId('other'), awaiting(SessionId('other'))]]))
    expect(h.posted.map(notification => notification.tag)).toEqual([`dsh-session-${SessionId('other')}`])
    h.dispose()
  })

  it('stays silent without granted permission', () => {
    const h = harness({ environment: { permission: () => 'prompt' as NotificationPermission } })
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    publish(h, idle({ pendingInteraction: 'approval:1' }))
    expect(h.posted).toEqual([])
    h.dispose()
  })

  it('stays silent while the completion preference is disabled and no per-trigger switches exist', () => {
    const notify = vi.fn(() => { throw new Error('must not notify') })
    const h = harness({ legacy: true, completionEnabled: false, environment: { notify } })
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    expect(notify).not.toHaveBeenCalled()
    h.dispose()
  })

  it('honors each switch independently', () => {
    const h = harness({ switches: { completion: false, attention: true, failure: true } })
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    expect(h.posted).toEqual([])
    publish(h, idle({ pendingInteraction: 'question:1' }))
    expect(h.posted).toHaveLength(1)
    h.dispose()

    const off = harness({ switches: { completion: true, attention: false, failure: false } })
    publish(off, idle({ pendingInteraction: 'question:1' }))
    publish(off, idle({ completionUnread: true, completionFailed: true }))
    expect(off.posted).toEqual([])
    off.dispose()
  })

  it('merges notifications of one Session inside the window at the highest severity', () => {
    const h = harness({ mergeWindowMs: 60_000 })
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    expect(h.posted).toHaveLength(1)
    // A weak edge shortly after joins the posted weak notification.
    h.advance(10_000)
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    expect(h.posted).toHaveLength(1)
    // A strong edge shortly after replaces it: one new sounding notification.
    h.advance(10_000)
    publish(h, idle({ pendingInteraction: 'approval:1' }))
    expect(h.posted.map(notification => [notification.title, notification.silent]))
      .toEqual([['Task finished', true], ['Needs your attention', false]])
    // Any further edge inside the window joins the strong notification.
    h.advance(10_000)
    publish(h, idle({ completionUnread: true, completionFailed: true }))
    expect(h.posted).toHaveLength(2)
    h.dispose()
  })

  it('notifies again once the window has elapsed', () => {
    const h = harness({ mergeWindowMs: 60_000 })
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    h.advance(60_000)
    publish(h, idle({ running: true }))
    publish(h, idle({ running: false }))
    expect(h.posted).toHaveLength(2)
    h.dispose()
  })

  it('merges per Session', () => {
    const h = harness()
    publish(h, idle({ running: true }), SessionId('a'))
    publish(h, idle({ running: true }), SessionId('b'))
    h.source.publish(new Map([
      [SessionId('a'), idle({ running: false })],
      [SessionId('b'), idle({ running: false })],
    ]))
    expect(h.posted.map(notification => notification.tag)).toEqual([
      `dsh-session-${SessionId('a')}`, `dsh-session-${SessionId('b')}`,
    ])
    h.dispose()
  })

  it('reads the merge window live', () => {
    let window = 60_000
    const listeners = new Set<() => void>()
    let snapshot: SessionStatusSnapshot = new Map()
    const posted: Posted[] = []
    const dispose = installCompletionNotifier({
      status: {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
      displayTitle: id => id,
      openSession: () => {},
      title: 't', body: '{title}',
      copy: COPY,
      now: () => 0,
      mergeWindowMs: () => window,
    }, {
      isHidden: () => true,
      permission: () => 'granted',
      requestPermission: async () => 'granted',
      notify: (title, notification) => {
        posted.push({ title, body: notification.body, tag: notification.tag, silent: notification.silent })
      },
      focus: () => {},
    }, () => true)
    const emit = (next: SessionStatus): void => {
      snapshot = new Map([[SessionId('s1'), next]])
      for (const listener of listeners) listener()
    }
    emit(idle({ running: true }))
    emit(idle({ running: false }))
    emit(idle({ running: true }))
    emit(idle({ running: false }))
    expect(posted).toHaveLength(1)
    window = 0
    emit(idle({ running: true }))
    emit(idle({ running: false }))
    expect(posted).toHaveLength(2)
    dispose()
  })

  it('returns a no-op disposer without a notification environment', () => {
    const dispose = installCompletionNotifier({
      status: {
        getSnapshot: () => new Map(),
        subscribe: () => () => {},
      },
      displayTitle: id => id,
      openSession: () => {},
      title: 't', body: '{title}',
    }, undefined, () => true)
    expect(typeof dispose).toBe('function')
    dispose()
  })
})

describe('browser notify environment', () => {
  it('is absent without the Notification constructor', () => {
    const held = (globalThis as { Notification?: typeof Notification }).Notification
    vi.stubGlobal('Notification', undefined)
    try {
      expect(browserNotifyEnvironment()).toBeUndefined()
    } finally {
      if (held !== undefined) vi.stubGlobal('Notification', held)
      else vi.unstubAllGlobals()
    }
  })
})
