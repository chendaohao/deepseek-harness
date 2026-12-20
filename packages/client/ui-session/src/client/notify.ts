/**
 * System-notification firing on Session status edges.
 *
 * Subscribes to the Session UI status snapshot and posts at most one system
 * notification per merge window for each Session whose status crosses a
 * notifying edge while the document is hidden and the Session is not the one
 * the visible main view shows. Edges rank as strong (the Session starts
 * awaiting this user, or ends with a failure) or weak (the Session stops
 * running normally); strong edges post with sound, weak ones request silence.
 * A click focuses the window and opens the Session.
 */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { DEFAULT_NOTIFY_MERGE_WINDOW_SECONDS } from '../notify-settings.ts'

/** The status facts the notifier reads; structurally the ui-session-status table. */
export interface NotifierStatus {
  readonly running: boolean | undefined
  readonly pendingInteraction: unknown
  readonly completionUnread: boolean
  readonly completionFailed: boolean
}
/** The status table the notifier reads: every Session's status by identity. */
export type NotifierStatusSnapshot = ReadonlyMap<SessionId, NotifierStatus>

/**
 * Notification severity of one status edge.
 * - `strong` — the Session needs this user now (a pending interaction appeared) or ended with a failure.
 * - `weak` — the Session stopped running normally.
 * - `none` — no notifying edge.
 */
export type NotifySeverity = 'strong' | 'weak' | 'none'

/** Which strong trigger an edge fired: a pending interaction or a failure. */
export type StrongTrigger = 'attention' | 'failure'

/** Document visibility and notification permission, browser-shaped for tests. */
export interface NotifyEnvironment {
  /** Whether the document is hidden from the user. */
  isHidden(): boolean
  /** Current Notification.permission, or absence on unsupported platforms. */
  permission(): NotificationPermission | undefined
  /** Ask the user for notification permission.
   * @returns the resolved permission. */
  requestPermission(): Promise<NotificationPermission | undefined>
  /**
   * Post one system notification.
   * @param title - notification title.
   * @param options - body, tag, the requested silence, and the click handler.
   */
  notify(title: string, options: {
    body: string
    tag: string
    /** Whether the notification asks the platform to stay silent; support is browser-dependent. */
    silent: boolean
    onClick(): void
  }): void
  /** Focus the window (a notification click target). */
  focus(): void
}

/**
 * The browser environment, absent on platforms without Notification.
 * @returns the environment, or undefined when the globals are unavailable.
 */
export function browserNotifyEnvironment(): NotifyEnvironment | undefined {
  const globals = globalThis as { document?: Document; Notification?: typeof Notification }
  if (globals.document === undefined || globals.Notification === undefined) return undefined
  return {
    isHidden: () => document.hidden,
    permission: () => Notification.permission,
    requestPermission: async () => {
      const result = await Notification.requestPermission()
      return result
    },
    notify: (title, options) => {
      const posted = new Notification(title, { body: options.body, tag: options.tag, silent: options.silent })
      posted.onclick = () => { options.onClick() }
    },
    focus: () => { window.focus() },
  }
}

/** Localized notification copy for the weak and the two strong triggers. */
export interface NotifyCopy {
  /** Weak: a Session stopped running normally. */
  readonly completed: { readonly title: string; readonly body: string }
  /** Strong: a Session awaits this user. */
  readonly attention: { readonly title: string; readonly body: string }
  /** Strong: a Session ended with a failure. */
  readonly failed: { readonly title: string; readonly body: string }
}

/** Live preferences read on every status publication. */
export interface NotifySwitches {
  /** Weak completion notifications. */
  readonly completion: boolean
  /** Strong pending-interaction notifications. */
  readonly attention: boolean
  /** Strong failure notifications. */
  readonly failure: boolean
}

/** One status edge with the strong trigger that raised it. */
export interface NotifyingEdge {
  readonly severity: Exclude<NotifySeverity, 'none'>
  /** The strong trigger; `completed` for a weak edge. */
  readonly trigger: StrongTrigger | 'completed'
}

/**
 * Classify one Session's status transition into the notification it warrants.
 * A strong edge wins when strong and weak edges land in the same publication;
 * a completion that failed is not a weak edge. No browser state is read here.
 * @param previous - the last observed status; undefined for a Session first seen now.
 * @param next - the current status.
 * @returns the edge to notify, or undefined when nothing should fire.
 */
export function classifyStatusEdge(
  previous: NotifierStatus | undefined,
  next: NotifierStatus,
): NotifyingEdge | undefined {
  const awaiting = previous?.pendingInteraction === undefined && next.pendingInteraction !== undefined
  if (awaiting) return { severity: 'strong', trigger: 'attention' }
  const failed = previous !== undefined && !previous.completionFailed && next.completionFailed
  if (failed) return { severity: 'strong', trigger: 'failure' }
  const stopped = previous?.running === true && next.running !== true
  if (stopped && !next.completionFailed) return { severity: 'weak', trigger: 'completed' }
  return undefined
}

/** Inputs of {@link installCompletionNotifier}. */
export interface CompletionNotifierInputs {
  /** Session UI status source (running / pending / completionUnread / completionFailed per Session). */
  readonly status: ObservableSnapshot<NotifierStatusSnapshot>
  /** Display title lookup for one Session. */
  readonly displayTitle: (sessionId: SessionId) => string
  /** Open one Session in the main view. */
  readonly openSession: (sessionId: SessionId) => void
  /** Localized title template (weak completion). Kept for the original call site; {@link NotifyCopy} overrides it. */
  readonly title: string
  /** Localized body template carrying `{title}` (weak completion). */
  readonly body: string
  /** Localized copy per trigger; defaults to {@link title} / {@link body} for every trigger. */
  readonly copy?: NotifyCopy
  /** Current time in milliseconds for the merge window; defaults to `Date.now`. */
  readonly now?: () => number
  /** Merge window in milliseconds; several edges of one Session inside it post once at the highest severity. */
  readonly mergeWindowMs?: () => number
  /** Whether the user is currently looking at one Session (the visible main view shows it). */
  readonly isViewed?: (sessionId: SessionId) => boolean
  /** Live switches per severity; defaults to the original single completion switch. */
  readonly switches?: () => NotifySwitches
}

interface MergeRecord {
  readonly at: number
  readonly severity: Exclude<NotifySeverity, 'none'>
}

/**
 * Watch Session status edges and fire notifications while hidden.
 * @param inputs - status source, titles, navigation, localized copy, merge window, and switches.
 * @param environment - platform notification surface; undefined disables.
 * @param enabled - live preference for weak completion notifications: they fire only while true.
 * @returns the disposer removing the subscription.
 */
export function installCompletionNotifier(
  inputs: CompletionNotifierInputs,
  environment: NotifyEnvironment | undefined,
  enabled: () => boolean,
): () => void {
  if (environment === undefined) return () => {}
  const seen = new Map<SessionId, NotifierStatus>()
  const merged = new Map<SessionId, MergeRecord>()
  const now = inputs.now ?? Date.now
  const mergeWindowMs = inputs.mergeWindowMs ?? (() => DEFAULT_NOTIFY_MERGE_WINDOW_SECONDS * 1000)
  const copyFor = (trigger: StrongTrigger | 'completed'): { readonly title: string; readonly body: string } => {
    const copy = inputs.copy
    if (copy === undefined) return { title: inputs.title, body: inputs.body }
    if (trigger === 'attention') return copy.attention
    if (trigger === 'failure') return copy.failed
    return copy.completed
  }
  return inputs.status.subscribe(() => {
    const hidden = environment.isHidden()
    for (const [id, status] of inputs.status.getSnapshot()) {
      const edge = classifyStatusEdge(seen.get(id), status)
      seen.set(id, status)
      if (edge === undefined) continue
      // An attended document, or the Session the user is looking at, needs no system notification.
      if (!hidden || inputs.isViewed?.(id) === true) continue
      if (environment.permission() !== 'granted') continue
      if (!switchEnabled(inputs, enabled, edge.trigger)) continue
      const time = now()
      const record = merged.get(id)
      if (record !== undefined && time - record.at < mergeWindowMs()) {
        // Inside the window one notification stands: a weaker or equal edge joins it, a stronger one replaces it.
        if (record.severity === 'strong' || edge.severity === 'weak') continue
      }
      merged.set(id, { at: time, severity: edge.severity })
      const copy = copyFor(edge.trigger)
      environment.notify(copy.title, {
        body: copy.body.replace('{title}', inputs.displayTitle(id)),
        tag: `dsh-session-${id}`,
        silent: edge.severity === 'weak',
        onClick: () => {
          environment.focus()
          inputs.openSession(id)
        },
      })
    }
  })
}

/** Whether the switch for one trigger is on; without per-trigger switches only completion is ever enabled. */
function switchEnabled(
  inputs: Pick<CompletionNotifierInputs, 'switches'>,
  enabled: () => boolean,
  trigger: StrongTrigger | 'completed',
): boolean {
  if (inputs.switches === undefined) return trigger === 'completed' && enabled()
  const switches = inputs.switches()
  return trigger === 'completed' ? switches.completion : switches[trigger]
}
