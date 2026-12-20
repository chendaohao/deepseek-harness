/** Host registration for Session notification preferences. */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile, Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { NotifySettings } from './notify-settings.ts'

import { NotifySettingsFields } from './notify-settings.ts'

export { NOTIFY_SETTINGS_NAMESPACE, type NotifySettings } from './notify-settings.ts'

/** Live preferences projected to the browser. */
export interface Config {
  /** Whether a silent system notification fires when a Session stops running normally in a hidden document. */
  completionNotifications: Volatile<NotifySettings['completionNotifications']>
  /** Whether a system notification with sound fires when a Session starts awaiting this user in a hidden document. */
  attentionNotifications: Volatile<NotifySettings['attentionNotifications']>
  /** Whether a system notification with sound fires when a Session ends with a failure in a hidden document. */
  failureNotifications: Volatile<NotifySettings['failureNotifications']>
  /** Seconds during which notifications of one Session merge into one at the highest severity. */
  notifyMergeWindowSeconds: Volatile<NotifySettings['notifyMergeWindowSeconds']>
}

/** Live preference schema registered under the settings namespace. */
export const Config = z.object({
  completionNotifications: NotifySettingsFields.completionNotifications.volatile(),
  attentionNotifications: NotifySettingsFields.attentionNotifications.volatile(),
  failureNotifications: NotifySettingsFields.failureNotifications.volatile(),
  notifyMergeWindowSeconds: NotifySettingsFields.notifyMergeWindowSeconds.volatile(),
})

/**
 * Registers the Session notification preference namespace.
 * @param ctx Plugin context used for optional settings presentation.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
