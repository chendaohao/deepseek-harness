/** Session notification preferences stored in the Host user-settings document. */

import z from '@deepseek-ai/schemastery'

/** Settings namespace owned by this package's notification preferences. */
export const NOTIFY_SETTINGS_NAMESPACE = 'ui-session'

/**
 * Default merge window, in seconds, for notifications of one Session.
 * Several edges inside the window post one notification at the highest severity.
 */
export const DEFAULT_NOTIFY_MERGE_WINDOW_SECONDS = 60

/** Durable section shared by the Host schema and the browser scope. */
export interface NotifySettings {
  /** Whether a silent system notification fires when a Session stops running normally while the page is hidden. */
  completionNotifications?: boolean
  /** Whether a system notification with sound fires when a Session starts awaiting this user. Default on. */
  attentionNotifications?: boolean
  /** Whether a system notification with sound fires when a Session ends with a failure. Default on. */
  failureNotifications?: boolean
  /** Seconds during which notifications of one Session merge into one at the highest severity. */
  notifyMergeWindowSeconds?: number
}

/** Durable schema; also the wire envelope the browser scope validates against. */
export const NotifySettingsFields = {
  completionNotifications: z.boolean().default(false),
  attentionNotifications: z.boolean().default(true),
  failureNotifications: z.boolean().default(true),
  notifyMergeWindowSeconds: z.natural().min(0).default(DEFAULT_NOTIFY_MERGE_WINDOW_SECONDS),
}
