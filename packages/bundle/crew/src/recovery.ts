/**
 * Terminal-route recovery attribution and commander tool admission for Crew.
 * A route replacement is the explicit user recovery action; changing the
 * current route without that action only bypasses a block while it differs.
 * @module @deepseek-ai/dsh-crew/recovery
 */

import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { PreToolDecision, ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { SubagentRouteResolution, SubagentWorkerRouteSettings } from '@deepseek-ai/dsh-tool-subagent/worker-route-settings'
import type {} from '@deepseek-ai/dsh-tool-subagent/route-settings-registry'
// Type-only: pulls the `subagent/route-preflighted` Context merge into this program.
import type {} from '@deepseek-ai/dsh-tool-subagent'
import type {} from '@deepseek-ai/dsh-subagent'
import { CREW_ROLES } from './routes.ts'
import { currentAgentPreset, isCrewSession } from './identity.ts'
import type { CrewRole } from './types.ts'

/** Structured identity attached to a recovery-required tool denial. */
export const CREW_RECOVERY_ERROR_INFO = {
  name: 'CrewRecoveryError',
  code: 'CREW_ROUTE_RECOVERY_REQUIRED',
} as const

/** Failure codes whose route must not be retried without user recovery. */
export const CREW_RECOVERY_FAILURE_CODES: ReadonlySet<string> = new Set([
  'QUOTA',
  'ACCOUNT_QUOTA',
  'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'NO_CREDENTIAL_STORE',
])

/** Failed request route; an omitted effort cannot prove an effort-only change. */
export interface CrewRecoveryRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Latest terminal block for one role; null requires explicit recovery even after route edits. */
export interface CrewRecoveryBlock {
  readonly route: CrewRecoveryRoute | null
  /** Session sequence of this failure, for compare-and-set recovery confirmation. */
  readonly seq: number
}

/** At most one terminal block per Crew role. */
export type CrewRecoveryState = Partial<Record<CrewRole, CrewRecoveryBlock | undefined>>

/** Role route-settings namespaces consulted at each guarded call. */
export type CrewRecoveryNamespaces = Record<CrewRole, string>

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** A role tool failed before creating a child; log-only recovery attribution. */
    'crew/route-failed': {
      /** Role whose delegation failed. */
      role: CrewRole
      /**
       * Exact route that failed preflight. The effort stays absent when the
       * request named none and inherited none, so a block derived from this
       * record never claims an effort the failing request did not use.
       */
      route: CrewRecoveryRoute
      /** Structured routing code from the failed tool result. */
      code: string
    }
  }
}

/** Recovery state exposed to the formation and its Remote callers. */
export interface CrewRecoveryReader {
  /** Roles whose blocked route is still current. */
  required(session: Session): readonly CrewRole[]
  /** Sequence of the role's latest recorded failure, used to reject stale confirmations. */
  failureSeq(session: Session, role: CrewRole): number | undefined
}

const recoveryRouteSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
}).strict()
const recoveryBlockSchema = z.object({
  route: recoveryRouteSchema.nullable(),
  seq: z.number().int().nonnegative(),
}).strict()
const recoveryStateSchema = z.object({
  worker: recoveryBlockSchema.optional(),
  planner: recoveryBlockSchema.optional(),
  reviewer: recoveryBlockSchema.optional(),
}).strict()

const ROLE_BY_PRESET = new Map<string, CrewRole>([
  ['crew-worker', 'worker'],
  ['crew-planner', 'planner'],
  ['crew-reviewer', 'reviewer'],
])
const ROLE_BY_TOOL = new Map<string, CrewRole>([
  ['worker', 'worker'],
  ['planner', 'planner'],
  ['reviewer', 'reviewer'],
])

/** Host-only fold of terminal settlements and explicit role-route recoveries. */
export const crewRecoveryProjectionDefinition = {
  key: 'crewRecovery',
  stateVersion: 1,
  stateSchema: recoveryStateSchema,
  init: (): CrewRecoveryState => ({}),
  apply: (state, event) => {
    if (event.type === 'crew/route-replaced' || event.type === 'crew/route-confirmed') {
      const role = event.data.role
      if (state[role] === undefined) return state
      // Rebuilt without the recovered role; the other two keep their blocks.
      const next: CrewRecoveryState = {}
      for (const candidate of CREW_ROLES) {
        const block = state[candidate]
        if (candidate !== role && block !== undefined) next[candidate] = block
      }
      return next
    }
    if (event.type === 'crew/route-failed') {
      return {
        ...state,
        [event.data.role]: { route: { ...event.data.route }, seq: event.seq },
      }
    }
    if (event.type !== 'user/message') return state
    const source = event.data.source
    if (source.kind !== 'subagent-settled') return state
    const attribution = source as SettlementAttribution
    if (attribution.failure === undefined || !CREW_RECOVERY_FAILURE_CODES.has(attribution.failure.code)) return state
    const role = attribution.agentPreset === undefined ? undefined : ROLE_BY_PRESET.get(attribution.agentPreset)
    if (role === undefined) return state
    const failed = attribution.modelRoute
    const route: CrewRecoveryRoute | null = failed === undefined ? null : {
      provider: failed.provider,
      model: failed.model,
      ...failed.reasoningEffort === undefined ? {} : { reasoningEffort: failed.reasoningEffort },
    }
    return { ...state, [role]: { route, seq: event.seq } }
  },
} satisfies ProjectionDefinition<'crewRecovery', CrewRecoveryState>

type TargetLookup =
  | { readonly known: true; readonly role: CrewRole | undefined }
  | { readonly known: false }

/** Optional settlement attribution; historical notices omit every field. */
interface SettlementAttribution {
  readonly failure?: { readonly code: string }
  readonly agentPreset?: string
  readonly modelRoute?: CrewRecoveryRoute
}

function denial(role: CrewRole | undefined): PreToolDecision {
  const prefix = role === undefined ? 'Crew route recovery is required' : `Crew ${role} route recovery is required`
  return {
    kind: 'deny',
    reason: `${prefix}. Use the session header's Change route action before delegating or sending messages. `
      + 'Select a different provider, model, or reasoning effort, or re-confirm the same route after its quota window recovers.',
    info: CREW_RECOVERY_ERROR_INFO,
  }
}

function routeAllows(block: CrewRecoveryBlock, current: SubagentWorkerRouteSettings): boolean {
  if (block.route === null) return false
  if (block.route.provider !== current.provider || block.route.model !== current.model) return true
  return block.route.reasoningEffort !== undefined && block.route.reasoningEffort !== current.reasoningEffort
}

function hasBlock(state: CrewRecoveryState): boolean {
  return CREW_ROLES.some(role => state[role] !== undefined)
}

function targetName(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null || !('agent' in args)) return undefined
  const value = (args as { agent?: unknown }).agent
  return typeof value === 'string' ? value : undefined
}

/** Install the host projection and the commander-only pre-execute recovery gate.
 * @param ctx - formation context providing projection registration and tool events.
 * @param namespaces - role route-settings namespaces read at each guarded call.
 * @returns a reader naming roles that currently require explicit route recovery.
 */
export async function startCrewRecovery(
  ctx: Context,
  namespaces: CrewRecoveryNamespaces,
): Promise<CrewRecoveryReader> {
  const requireResolution = (namespace: string): SubagentRouteResolution => {
    const resolution = ctx.subagentRouteSettings.resolutionOf(namespace)
    if (resolution === undefined) throw new Error(`crew recovery: route-settings namespace "${namespace}" has no serving row`)
    return resolution
  }
  const resolutions: Record<CrewRole, SubagentRouteResolution> = {
    worker: requireResolution(namespaces.worker),
    planner: requireResolution(namespaces.planner),
    reviewer: requireResolution(namespaces.reviewer),
  }
  const handle: ProjectionHandle<CrewRecoveryState> = await ctx.sessionProjections.register(crewRecoveryProjectionDefinition)
  /**
   * The route each in-flight delegation actually preflighted, keyed by the
   * execution's own token.
   *
   * A model-supplied call id is not unique: two Crew Sessions can emit the same
   * one, and a second registration under that key would overwrite the first, so
   * a failure could be recorded against another Session's route and leave the
   * real one unblocked. The token is minted per execution and is the only
   * identity that cannot collide across callers.
   */
  const preflightedRoutes = new Map<ToolExecutionToken, { role: CrewRole; route: CrewRecoveryRoute }>()
  /** The route each in-flight delegation was admitted under, before its preflight reports. */
  const admittedRoutes = new Map<ToolExecutionToken, { role: CrewRole; route: CrewRecoveryRoute }>()
  /** Owner of each in-flight delegation, so a token's cleanup never needs the argument name. */
  const delegationOwners = new Map<ToolExecutionToken, Session>()

  const currentRoute = (role: CrewRole, session: Session): SubagentWorkerRouteSettings => {
    const resolution = resolutions[role]
    return resolution.forSession(session) ?? resolution.current()
  }
  const asRecoveryRoute = (route: SubagentWorkerRouteSettings): CrewRecoveryRoute => ({
    provider: route.provider,
    model: route.model,
    reasoningEffort: route.reasoningEffort,
  })
  const authorize = (role: CrewRole, session: Session, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const block = handle.stateOf(session)[role]
    if (block === undefined || routeAllows(block, currentRoute(role, session))) return next()
    return Promise.resolve(denial(role))
  }
  const lookupTarget = async (exec: ToolExecution): Promise<TargetLookup> => {
    const caller = exec.agent
    const subagents = ctx.get('subagents')
    const name = targetName(exec.arguments)
    if (caller === undefined || subagents === undefined || name === undefined) return { known: false }
    try {
      const targetId: SessionId = await subagents.resolveName(caller, name, exec.signal)
      const live = ctx.get('sessions')?.get(targetId)
      if (live !== undefined) return { known: true, role: ROLE_BY_PRESET.get(currentAgentPreset(ctx, live) ?? '') }
      const query: SessionQueryEngine | undefined = ctx.get('sessionQuery')
      if (query === undefined) return { known: false }
      const preset = await query.inspectSession(targetId, session => currentAgentPreset(ctx, session), exec.signal)
      return { known: true, role: ROLE_BY_PRESET.get(preset ?? '') }
    } catch (_targetUnavailable) {
      exec.signal.throwIfAborted()
      // A blocked caller must not silently continue to an unverifiable target.
      return { known: false }
    }
  }

  ctx.on('subagent/route-preflighted', (token, route) => {
    const admitted = admittedRoutes.get(token)
    if (admitted === undefined) return
    preflightedRoutes.set(token, {
      role: admitted.role,
      route: {
        provider: route.provider,
        model: route.model,
        ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
      },
    })
  })

  ctx.on('tools/result', (exec, result) => {
    const admitted = admittedRoutes.get(exec.token)
    const preflighted = preflightedRoutes.get(exec.token)
    const owner = delegationOwners.get(exec.token)
    admittedRoutes.delete(exec.token)
    preflightedRoutes.delete(exec.token)
    delegationOwners.delete(exec.token)
    const parent = exec.agent?.session ?? owner
    const role = admitted?.role ?? ROLE_BY_TOOL.get(exec.name)
    if (parent === undefined || !isCrewSession(ctx, parent) || role === undefined) return
    if (!result.isError) return
    const code = result.error.info?.code
    if (code === undefined || !CREW_RECOVERY_FAILURE_CODES.has(code)) return
    // The route that failed is the one preflight attempted: re-reading the
    // setting here could already name a route the call never used, which would
    // leave the real failing route unblocked.
    const route = preflighted?.route
      ?? admitted?.route
      ?? asRecoveryRoute(currentRoute(role, parent))
    // Preflight rejects before a child exists, so the failed tool result is the
    // only durable place that can account for this route failure.
    parent.append('crew/route-failed', { role, route: { ...route }, code })
  })

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const parent = exec.agent?.session
    if (parent === undefined || !isCrewSession(ctx, parent)) return next()
    const delegationRole = ROLE_BY_TOOL.get(exec.name)
    if (delegationRole !== undefined) {
      // Record the admitted route under this execution's own token. It is the
      // fallback only: a delegation that reaches its preflight supersedes it
      // with the route actually validated, and the result handler prefers that.
      admittedRoutes.set(exec.token, { role: delegationRole, route: asRecoveryRoute(currentRoute(delegationRole, parent)) })
      delegationOwners.set(exec.token, parent)
    }
    const state = handle.stateOf(parent)
    if (!hasBlock(state)) return next()
    if (delegationRole !== undefined) return authorize(delegationRole, parent, next)
    if (exec.name !== 'send_message') return next()

    const target = await lookupTarget(exec)
    const latest = handle.stateOf(parent)
    if (!hasBlock(latest)) return next()
    if (!target.known) return denial(undefined)
    if (target.role === undefined) return next()
    return authorize(target.role, parent, next)
  })
  return {
    required: session => CREW_ROLES.filter((role) => {
      const block = handle.stateOf(session)[role]
      return block !== undefined && !routeAllows(block, currentRoute(role, session))
    }),
    failureSeq: (session, role) => handle.stateOf(session)[role]?.seq,
  }
}
