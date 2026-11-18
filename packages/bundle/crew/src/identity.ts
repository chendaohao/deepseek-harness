/**
 * Current Crew identity from the Session's preset projection rather than its creation header.
 * @module @deepseek-ai/dsh-crew/identity
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
// Type-only: supplies the optional `agentPresets` Context service declaration.
import type {} from '@deepseek-ai/dsh-agent-preset-registry'

/**
 * Read the preset currently recorded for a Session without requiring the registry service.
 * @param ctx - context optionally carrying the preset registry and projection registry.
 * @param session - Session whose current preset is read.
 * @returns the registry or checkpoint value when available, otherwise the creation header value.
 */
export function currentAgentPreset(ctx: Context, session: Session): string | null | undefined {
  const current = ctx.get('agentPresets')?.presetForSession(session)
  if (current !== undefined) return current
  const checkpoint = ctx.get('sessionProjections')?.checkpoint(session).agentPreset?.val
  if (checkpoint === null || typeof checkpoint === 'string') return checkpoint
  return session.header.agentPreset
}

/**
 * Test whether a Session currently runs the Crew commander preset, including a blank-Session preset switch.
 * @param ctx - context optionally carrying the preset registry and projection registry.
 * @param session - Session whose current preset is checked.
 * @returns whether the effective preset is `crew`.
 */
export function isCrewSession(ctx: Context, session: Session): boolean {
  return currentAgentPreset(ctx, session) === 'crew'
}
