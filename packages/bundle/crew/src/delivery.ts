/**
 * Crew delivery acceptance: bind a reviewer PASS to the current goal revision
 * and the latest implementation settlement or Commander write, and refuse
 * completion while implementation work is still in flight.
 * @module @deepseek-ai/dsh-crew/delivery
 */

import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type {} from '@deepseek-ai/dsh-goal'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { isCrewSession } from './identity.ts'

/** Structured identity attached when completion lacks a current delivery PASS. */
export const CREW_DELIVERY_ERROR_INFO = {
  name: 'CrewDeliveryError',
  code: 'CREW_DELIVERY_REVIEW_REQUIRED',
} as const

interface CurrentGoal {
  readonly id: string
  readonly revision: number
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
}

interface DeliveryReview {
  readonly goalId: string
  readonly goalRevision: number
  readonly reportPath: string
  readonly seq: number
}

/** Latest delivery state for one Crew commander Session. */
export interface CrewDeliveryState {
  readonly current: CurrentGoal | null
  readonly review?: DeliveryReview | undefined
  /** Seq of the latest settlement or Commander write result that may have changed the workspace. */
  readonly latestImplementationSeq?: number | undefined
  /**
   * Commander write-capable calls whose outcome is not yet recorded, keyed by
   * {@link callIdentity}. A pending call may already have changed the workspace,
   * so it blocks completion until its result arrives. The stored coordinates let
   * a synthesized result that cites no `tool/call` still be matched, so a crash
   * cannot strand a write nobody can resolve. The property keeps its original
   * name for checkpoint compatibility.
   */
  readonly pendingGitWrites: Readonly<Record<string, PendingWrite>>
}

const currentGoalSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().positive(),
  phase: z.enum(['active', 'paused', 'blocked', 'complete']),
}).strict()
const reviewSchema = z.object({
  goalId: z.string().min(1),
  goalRevision: z.number().int().positive(),
  reportPath: z.string().min(1),
  seq: z.number().int().nonnegative(),
}).strict()
const pendingGitWriteSchema = z.object({
  turn: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  callId: z.string().min(1),
}).strict()
const deliveryStateSchema = z.object({
  current: currentGoalSchema.nullable(),
  review: reviewSchema.optional(),
  latestImplementationSeq: z.number().int().nonnegative().optional(),
  pendingGitWrites: z.record(z.string(), pendingGitWriteSchema),
}).strict()
const reviewResultSchema = z.object({
  verdict: z.enum(['PASS', 'FAIL']),
  reportPath: z.string().min(1),
  goalId: z.string().min(1).optional(),
  goalRevision: z.number().int().positive().optional(),
}).strict()

/** Coordinates of one outstanding write, recorded so any of its results can find it. */
interface PendingWrite {
  readonly turn: number
  readonly step: number
  readonly callId: string
}

/** `crew_git` operations that always change repository or remote state. */
const GIT_WRITES = new Set([
  'checkout', 'reset', 'restore', 'stash', 'clean', 'commit', 'push',
  'rebase', 'merge', 'switch', 'fetch',
])

/** `crew_git` operations that cannot change repository or remote state. */
const GIT_READS = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse', 'rev-list'])

/** Failures whose structured identity proves that no write was dispatched. */
const PRE_DISPATCH_FAILURE_CODES = new Set([
  'INVALID_ARGS',
  'TOOL_NOT_STARTED',
  'ABORTED_BEFORE_DISPATCH',
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  // crew_git validates its allowlist and cwd before resolving or spawning Git.
  'CREW_GIT_ARGUMENTS',
])

/**
 * Options `git.ts` accepts on a `branch` query. Mirrors `ALLOWED_OPTIONS.branch`
 * there; a new query option must be added in both places, and `branchForm`
 * remains the authority on which form a call expresses.
 */
const BRANCH_QUERY_OPTIONS = [
  '--list', '--all', '-a', '--remotes', '-r', '--show-current', '--verbose', '-v',
  '--contains=', '--no-contains=', '--merged=', '--no-merged=', '--points-at=', '--format=', '--sort=',
] as const

const IMPLEMENTATION_TOOLS = new Set([
  'bash', 'pwsh', 'write', 'edit', 'apply_patch', 'run_code',
  'mcp__filesystem__write_file', 'mcp__filesystem__append_file',
  'mcp__filesystem__edit_file', 'mcp__filesystem__move_file',
  'mcp__filesystem__copy_file', 'mcp__filesystem__create_directory',
  'ssh_exec', 'ssh_upload', 'ssh_download',
])

/** Optional settlement fields; historical notices omit them. */
interface SettlementAttribution {
  readonly stopReason?: string | undefined
  readonly agentPreset?: string | undefined
  readonly structured?: unknown
  readonly toolNames?: readonly string[] | undefined
  readonly attemptedToolNames?: readonly string[] | undefined
  readonly senderSessionId: string
}

/**
 * The settlement notice a `user/message` carries.
 * @param event - any committed session event.
 * @returns the notice's attribution, or undefined for another message.
 */
function settlement(event: SessionEvent): SettlementAttribution | undefined {
  if (event.type !== 'user/message') return undefined
  const source = event.data.source
  return source.kind === 'subagent-settled' ? source : undefined
}

/**
 * Identity of one tool call inside this log. A projection replays from the log,
 * so the process-local execution token is not available here; the durable
 * equivalent is the `tool/call` event's own seq, which its `tool/result` cites
 * in `sourceEventSeqs`. `callId` alone is model-chosen and repeats across
 * steps, so it cannot identify a write.
 */
function callIdentity(seq: number): string {
  return `call:${seq}`
}

/**
 * The outstanding write a `tool/result` answers. A result usually cites its
 * call through `sourceEventSeqs`; recovery synthesizes one without that
 * citation when the call never started, so the stored coordinates are the
 * fallback that keeps a crash from stranding a write.
 * @param pending - writes with no recorded outcome.
 * @param event - the arriving result.
 * @returns the matching key, or undefined when this result closes no write.
 */
function resultIdentity(
  pending: Readonly<Record<string, PendingWrite>>,
  event: SessionEvent<'tool/result'>,
): string | undefined {
  const cited = event.sourceEventSeqs?.[0]
  if (cited !== undefined) return callIdentity(cited)
  const matches = Object.entries(pending)
    .filter(([, write]) => write.turn === event.data.turn
      && write.step === event.data.step
      && write.callId === event.data.message.toolCallId)
    .map(([key]) => key)
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * Whether one `branch` argv expresses the read-only form.
 * @param args - literal arguments after `branch`.
 * @returns whether `git.ts`'s `branchForm` would classify them as a query.
 */
function branchIsQuery(args: readonly string[]): boolean {
  const options: string[] = []
  const positionals: string[] = []
  for (const arg of args) {
    if (arg.length === 0 || arg.includes('\0') || arg === '--') return false
    if (!arg.startsWith('-')) {
      positionals.push(arg)
      continue
    }
    if (!BRANCH_QUERY_OPTIONS.some(option => arg === option || option.endsWith('=') && arg.startsWith(option))) return false
    options.push(arg)
  }
  if (options.length === 0) return positionals.length === 0
  if (options.includes('--show-current')) return options.length === 1 && positionals.length === 0
  if (options.includes('--list')) return true
  return positionals.length === 0
}

/** Record one call whose implementation outcome remains outstanding. */
function pendingWrite(event: SessionEvent<'tool/call'>): { readonly key: string; readonly write: PendingWrite } {
  return {
    key: callIdentity(event.seq),
    write: { turn: event.data.turn, step: event.data.step, callId: event.data.callId },
  }
}

/**
 * The call identity of one Commander write, or undefined for a read-only call.
 * Ambiguous input counts as a write until a structured result proves that
 * validation prevented dispatch: the delivery gate must not lose an
 * implementation that may have reached the workspace.
 */
function commanderWriteCall(
  event: SessionEvent,
): { readonly key: string; readonly write: PendingWrite } | undefined {
  if (event.type !== 'tool/call') return undefined
  if (event.data.name !== 'crew_git') {
    return IMPLEMENTATION_TOOLS.has(event.data.name) ? pendingWrite(event) : undefined
  }
  let operation: unknown
  let rawArgs: unknown
  try {
    const args: unknown = JSON.parse(event.data.arguments)
    if (typeof args === 'object' && args !== null) {
      operation = Reflect.get(args, 'operation')
      rawArgs = Reflect.get(args, 'args')
    }
  } catch (_invalidToolArguments) {
    // Only the matching result can prove malformed arguments were never dispatched.
    return pendingWrite(event)
  }
  if (typeof operation !== 'string') return pendingWrite(event)
  const literalArgs: readonly string[] | undefined = Array.isArray(rawArgs)
    ? rawArgs.every((entry): entry is string => typeof entry === 'string') ? rawArgs : undefined
    : undefined
  const mutates = operation === 'branch'
    ? literalArgs === undefined || !branchIsQuery(literalArgs)
    : GIT_WRITES.has(operation) || !GIT_READS.has(operation)
  return mutates ? pendingWrite(event) : undefined
}

/** Whether a result proves its write-capable call never dispatched a write. */
function preDispatchFailure(event: SessionEvent<'tool/result'>): boolean {
  return event.data.message.isError === true
    && event.data.error !== undefined
    && PRE_DISPATCH_FAILURE_CODES.has(event.data.error.code)
}

/**
 * Whether one settlement's child possibly changed the workspace.
 * @param source - the settling child's notice attribution.
 * @returns whether any call that may have dispatched used a tool that can write.
 */
function implementedWork(source: SettlementAttribution): boolean {
  // Historical notices carry only successful results; current notices also
  // retain failed and unknown calls that may already have implemented work.
  const toolNames = source.attemptedToolNames ?? source.toolNames
  return toolNames?.some(name => IMPLEMENTATION_TOOLS.has(name)) === true
}

/** Host-only fold of goal identity, implementation work, and reviewer verdicts. */
export const crewDeliveryProjectionDefinition = {
  key: 'crewDelivery',
  // v2 changed `pendingGitWrites` values from `true` to the write's
  // coordinates, so a v1 checkpoint cannot be read as v2 state.
  stateVersion: 2,
  stateSchema: deliveryStateSchema,
  init: (): CrewDeliveryState => ({ current: null, pendingGitWrites: {} }),
  apply: (state, event) => {
    if (event.type === 'goal/change') {
      const current = event.data.operation === 'clear' ? null : {
        id: event.data.goal.id,
        revision: event.data.goal.revision,
        phase: event.data.goal.phase,
      }
      if (event.data.operation === 'clear' || event.data.operation === 'create') {
        // A new objective voids the previous goal's review and implementation
        // history. Outstanding writes survive: one may already have reached the
        // workspace and its result still has to be accounted.
        const next = { ...state, current }
        delete next.review
        delete next.latestImplementationSeq
        return next
      }
      return { ...state, current }
    }
    const writeCall = commanderWriteCall(event)
    if (writeCall !== undefined) {
      return { ...state, pendingGitWrites: { ...state.pendingGitWrites, [writeCall.key]: writeCall.write } }
    }
    if (event.type === 'tool/result') {
      const key = resultIdentity(state.pendingGitWrites, event)
      if (key === undefined || state.pendingGitWrites[key] === undefined) return state
      // Rebuilt without the settled key: a computed `delete` would let any key
      // reach the object, while this removes exactly the one the result named.
      const pending = Object.fromEntries(
        Object.entries(state.pendingGitWrites).filter(([candidate]) => candidate !== key),
      )
      return {
        ...state,
        pendingGitWrites: pending,
        // Only a structured pre-dispatch failure proves no write occurred.
        // Success, post-dispatch cancellation, cleanup failure, and unknown
        // outcomes all invalidate an earlier delivery PASS.
        ...preDispatchFailure(event) ? {} : { latestImplementationSeq: event.seq },
      }
    }
    const source = settlement(event)
    if (source === undefined) return state
    if (source.agentPreset === 'crew-worker') {
      return implementedWork(source) ? { ...state, latestImplementationSeq: event.seq } : state
    }
    if (source.agentPreset !== 'crew-reviewer') return state
    const result = source.stopReason === 'completed'
      ? reviewResultSchema.safeParse(source.structured).data
      : undefined
    if (result?.verdict !== 'PASS' || result.goalId === undefined || result.goalRevision === undefined) {
      if (state.review === undefined) return state
      const { review: _settled, ...voided } = state
      return voided
    }
    return {
      ...state,
      review: {
        goalId: result.goalId,
        goalRevision: result.goalRevision,
        reportPath: result.reportPath,
        seq: event.seq,
      },
    }
  },
} satisfies ProjectionDefinition<'crewDelivery', CrewDeliveryState>

/**
 * Role presets whose live child counts as implementation work in progress.
 * A running worker may already have written files without settling, which is
 * exactly the window a recorded settlement cannot describe.
 */
const ROLE_PRESETS = new Set(['crew-worker', 'crew-planner', 'crew-reviewer'])

/**
 * State fields that make a completion claim unsafe, or undefined when the
 * current goal's recorded evidence is complete and current.
 * @param state - delivery state at the Session cursor the append acts on.
 * @param goal - exact pre-completion goal snapshot.
 * @param runningRole - whether any Crew role child of this Session is still live.
 * @returns the reason completion must be refused, or undefined to allow it.
 */
function completionObstacle(
  state: CrewDeliveryState,
  goal: { readonly id: string; readonly revision: number },
  runningRole: boolean,
): string | undefined {
  if (runningRole) {
    return 'A Crew role child is still running and may change files; wait for its settlement before marking this goal complete.'
  }
  if (Object.keys(state.pendingGitWrites).length > 0) {
    return 'A Commander write has no recorded outcome; confirm the workspace state with a review before marking this goal complete.'
  }
  const review = state.review
  const latest = state.latestImplementationSeq
  if (latest === undefined) return undefined
  if (review !== undefined && review.goalId === goal.id && review.goalRevision === goal.revision
    && review.seq > latest) return undefined
  return 'Complete a reviewer delivery PASS after the latest implementation work and for the current goal revision before marking this goal complete.'
}

/**
 * Install the commander-only delivery policy on the goal completion commit
 * point. `goal/pre-complete` runs inside `GoalService.complete`, after the
 * compare-and-set check and immediately before the durable append, so it
 * cannot be raced by an event that arrives between the check and the write —
 * and it covers the `update_goal` tool and every Remote caller alike.
 * @param ctx - formation context providing projection registration and the goal domain.
 */
export async function startCrewDelivery(ctx: Context): Promise<void> {
  const handle: ProjectionHandle<CrewDeliveryState> = await ctx.sessionProjections.register(crewDeliveryProjectionDefinition)
  // A running child is live in this process and has no settlement notice yet;
  // settlement disposes its Session, so liveness alone is the in-flight signal.
  // It therefore needs no durable accounting, and a child orphaned by a dead
  // process stays unblocking: its account arrives as a settlement notice that
  // carries its own implementation evidence.
  const runningRole = (parent: Session): boolean => ctx.sessions.list().some(child =>
    child.header.parentSession === parent.id
    && ROLE_PRESETS.has(child.header.agentPreset ?? ''))
  ctx.on('goal/pre-complete', (payload, next) => {
    const session = payload.agent.session
    if (!isCrewSession(ctx, session)) return next()
    const obstacle = completionObstacle(handle.stateOf(session), payload.goal, runningRole(session))
    if (obstacle === undefined) return next()
    return { kind: 'deny', reason: obstacle, error: CREW_DELIVERY_ERROR_INFO }
  })
}
