/** General Settings row for one Session notification switch. */
import { useCallback, useId, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionNotifyKey } from './locales.ts'
import css from './NotifyRow.module.css'

/** The notification switches this package renders a General Settings row for. */
export type NotifyRowKind = 'completion' | 'attention' | 'failure'

/** Copy keys per row; the test id names the switch for assembled-page checks. */
interface RowCopy {
  readonly title: SessionNotifyKey
  readonly description: SessionNotifyKey
  readonly testId: string
}

const ROW_COPY: Readonly<Record<NotifyRowKind, RowCopy>> = {
  completion: {
    title: 'settings.notify.title', description: 'settings.notify.description', testId: 'settings-notify-completion',
  },
  attention: {
    title: 'settings.notify.attention.title', description: 'settings.notify.attention.description', testId: 'settings-notify-attention',
  },
  failure: {
    title: 'settings.notify.failure.title', description: 'settings.notify.failure.description', testId: 'settings-notify-failure',
  },
}

/** Accepted preference and ordered mutation supplied by the settings owner. */
export interface NotifyRowInjected {
  hooks: {
    /** Current preference of this row's switch, bound as useNotifyEnabled. */
    notifyEnabled: ObservableSnapshot<boolean>
  }
  /** Which notification switch this row edits. */
  kind: NotifyRowKind
  /** Enable or disable this notification; resolves after the write settles. */
  setNotifyEnabled(enabled: boolean): Promise<void>
  /** Live notification permission: granted, denied, prompt, or unsupported absence. */
  permission(): NotificationPermission | undefined
  /** Ask the browser for notification permission.
   * @returns the resolved permission, or absence on unsupported platforms. */
  requestPermission(): Promise<NotificationPermission | undefined>
}

/** Full Settings-row props. */
export type NotifyRowProps =
  PropsRuntime<'settings.general.item'>
  & PropsLocale<'sessionNotify'>
  & InjectFace<NotifyRowInjected>

/**
 * Render one notification toggle and its permission hint.
 * @param props - preference hook, writer, the row kind, permission state, and localized copy.
 * @returns the General Settings row.
 */
export function NotifyRow({
  useNotifyEnabled, kind, setNotifyEnabled, permission, requestPermission, t,
}: NotifyRowProps) {
  const copy = ROW_COPY[kind]
  const enabled = useNotifyEnabled(value => value)
  const [current, setCurrent] = useState<NotificationPermission | undefined>(permission)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const descriptionId = useId()
  const refreshPermission = useCallback(async (): Promise<NotificationPermission | undefined> => {
    const resolved = await requestPermission()
    setCurrent(resolved)
    return resolved
  }, [requestPermission])
  const change = useCallback((next: boolean): void => {
    setFailed(false)
    setBusy(true)
    void (async () => {
      try {
        if (next && permission() !== 'granted') {
          const resolved = await refreshPermission()
          if (resolved !== 'granted') return
        }
        await setNotifyEnabled(next)
      } catch {
        setFailed(true)
      } finally {
        setBusy(false)
      }
    })()
  }, [permission, refreshPermission, setNotifyEnabled])
  let hint: string | undefined
  if (current === undefined) hint = t('notify.unsupported')
  else if (current === 'denied') hint = t('notify.denied')
  return <div className={css.row} data-testid={copy.testId}>
    <div className={css.text}>
      <div className={css.title}>{t(copy.title)}</div>
      <div className={css.description} id={descriptionId}>{t(copy.description)}</div>
      {hint !== undefined && <div className={css.description} role="alert">{hint}</div>}
      {failed && <div className={css.description} role="alert">{t('settings.notify.error')}</div>}
    </div>
    <Switch
      checked={enabled}
      disabled={busy || current === 'denied' || current === undefined}
      label={t(copy.title)}
      describedBy={descriptionId}
      onChange={change}
    />
  </div>
}
