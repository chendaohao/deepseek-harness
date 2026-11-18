/**
 * Crew role concurrency and settlement-notice dispatch policy.
 * Counts the live subagent tree and reserves each admission until its child is
 * published or its tool call settles.
 * @module @deepseek-ai/dsh-crew/concurrency
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-subagent'
// Type-only: pulls the token-correlated `subagent/materialized` Context merge into this program.
import type {} from '@deepseek-ai/dsh-tool-subagent'
import { currentAgentPreset, isCrewSession } from './identity.ts'

const DEFAULT_MAX_ACTIVE_CHILDREN = 4

/** Crew role concurrency settings, sampled at each new delegation. */
export interface CrewConcurrencyConfig {
  /** Maximum active role children and admitted materializations per Crew Session. */
  readonly maxActiveChildren?: number
}

/** Validated Crew role concurrency settings. */
export const CrewConcurrencyConfigSchema = z.object({
  maxActiveChildren: z.number().step(1).min(1).default(DEFAULT_MAX_ACTIVE_CHILDREN),
})

interface TurnInputState {
  turn: number
  hasDirectUser: boolean
  hasSettlement: boolean
}

/** Structured identity attached when a Crew role concurrency limit is reached. */
export const CREW_CONCURRENCY_ERROR_INFO = {
  name: 'CrewConcurrencyError',
  code: 'CREW_CONCURRENCY_LIMIT_REACHED',
} as const

const ROLE_TOOLS = new Set(['worker', 'planner', 'reviewer'])
const ROLE_PRESETS = new Set(['crew-worker', 'crew-planner', 'crew-reviewer'])

/** Install Crew role admission and notification-only dispatch constraints.
 * @param ctx - formation context providing the subagent tree, Sessions, and tool events.
 * @param config - live concurrency settings read for each new role call.
 */
export function startCrewConcurrency(ctx: Context, config: () => Volatile<CrewConcurrencyConfig> | undefined): void {
  const pending = new Map<ToolExecution['token'], SessionId>()
  /** Published role children by id, retained until their run ends so stale tree reads cannot reopen a slot. */
  const materialized = new Map<SessionId, SessionId>()
  const turns = new WeakMap<Session, TurnInputState>()

  /**
   * Unpublished reservations this Crew Session holds ahead of one admitted call,
   * oldest first. A missing token already handed its child to `materialized`, so
   * every remaining reservation belongs to another call.
   */
  const olderReservations = (token: ToolExecution['token'], parentId: SessionId): number => {
    let older = 0
    for (const [candidate, owner] of pending) {
      if (candidate === token) return older
      if (owner === parentId) older += 1
    }
    return older
  }

  ctx.on('session/event', (session, event) => {
    if (!isCrewSession(ctx, session)) return
    if (event.type === 'turn/start') {
      turns.set(session, { turn: event.data.turn, hasDirectUser: false, hasSettlement: false })
      return
    }
    if (event.type !== 'user/message') return
    const current = turns.get(session)
    if (current === undefined) return
    if (event.data.source.kind === 'user') {
      turns.set(session, { ...current, hasDirectUser: true })
    } else if (event.data.source.kind === 'subagent-settled') {
      turns.set(session, { ...current, hasSettlement: true })
    }
  })
  ctx.on('tools/result', (exec) => { pending.delete(exec.token) })
  // Activation returns only after the manager commits the catalog. Moving the
  // exact execution's reservation at that point closes the start-to-catalog
  // window without confusing a send_message or cold-resume start edge for this
  // call. The published id remains in the budget until its run ends.
  ctx.on('subagent/materialized', (token, childId) => {
    const owner = pending.get(token)
    if (owner === undefined) return
    pending.delete(token)
    materialized.set(childId, owner)
  })
  ctx.on('subagent/end', (info) => { materialized.delete(info.id) })

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const parent = exec.agent?.session
    if (parent === undefined || !isCrewSession(ctx, parent) || !ROLE_TOOLS.has(exec.name)) return next()
    const current = ctx.agents.turnBoundaryOf(parent).openTurnStartSeq
    const input = turns.get(parent)
    const noticeOnly = current !== null && input !== undefined && input.hasSettlement && !input.hasDirectUser
    const limit = config()?.get().maxActiveChildren ?? DEFAULT_MAX_ACTIVE_CHILDREN
    // Reserve before the first await, so a concurrent batch's read of the same
    // tree cannot admit a second call into a slot this one already holds.
    pending.set(exec.token, parent.id)
    let descendants: SubagentDescendantListEntry[]
    try {
      descendants = await ctx.subagents.listDescendants(parent.id, exec.signal)
    } catch (error: unknown) {
      pending.delete(exec.token)
      throw error
    }
    const activeIds = new Set<SessionId>()
    for (const entry of descendants) {
      if (entry.kind !== 'child') continue
      if (entry.activity !== 'running') {
        materialized.delete(entry.id)
        continue
      }
      const child = ctx.sessions.get(entry.id)
      if (child !== undefined && ROLE_PRESETS.has(currentAgentPreset(ctx, child) ?? '')) activeIds.add(entry.id)
    }
    let active = activeIds.size
    for (const [childId, owner] of materialized) {
      // A tree read that already reports the child and the token handoff describe
      // one role, not two; a stale read still has the handoff to keep it occupied.
      if (owner === parent.id && !activeIds.has(childId)) active += 1
    }
    // The admitted set is `active` plus every unpublished reservation still
    // ahead of this one; this call's own reservation is outside its budget.
    const outstanding = active + olderReservations(exec.token, parent.id)
    if (noticeOnly && outstanding > 0) {
      pending.delete(exec.token)
      return {
        kind: 'deny',
        reason: `A settlement notice arrived while ${outstanding} Crew roles are still active. Collect the remaining results before opening new work; direct user input may change this decision.`,
        info: CREW_CONCURRENCY_ERROR_INFO,
      }
    }
    if (outstanding < limit) return next()
    pending.delete(exec.token)
    const reason = `Crew role concurrency limit reached (${outstanding}/${limit}); wait for a role to settle or continue an existing role instead.`
    return { kind: 'deny', reason, info: CREW_CONCURRENCY_ERROR_INFO }
  })
}
