/** Host face of the Session UI adapter: notification preference schema and settings registration without a settings service. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { apply } from '../src/index.ts'
import { DEFAULT_NOTIFY_MERGE_WINDOW_SECONDS, NotifySettingsFields } from '../src/notify-settings.ts'

describe('ui-session Host apply', () => {
  it('keeps the Host loader half inert without a settings service', () => {
    const ctx = new Context()
    // The settings registration waits on an optional service, so a roster that
    // never provides one must still load the plugin.
    expect(() => { apply(ctx) }).not.toThrow()
  })
})

describe('ui-session notification preferences', () => {
  it('defaults the two attention switches on, the silent completion switch off, and the merge window to 60 seconds', () => {
    // A user who changes nothing still hears about waiting and failed Sessions,
    // while ordinary progress stays silent.
    expect(Object.fromEntries(Object.entries(NotifySettingsFields).map(([field, schema]) => [field, schema()])))
      .toEqual({
        completionNotifications: false,
        attentionNotifications: true,
        failureNotifications: true,
        notifyMergeWindowSeconds: DEFAULT_NOTIFY_MERGE_WINDOW_SECONDS,
      })
  })

  it('accepts a zero merge window and rejects a fractional one', () => {
    expect(NotifySettingsFields.notifyMergeWindowSeconds(0)).toBe(0)
    expect(() => { NotifySettingsFields.notifyMergeWindowSeconds(1.5) }).toThrow()
  })
})
