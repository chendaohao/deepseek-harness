import { describe, expect, it } from 'vitest'
import { createSystemMessage, createUserMessage, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import { STRUCTURED_OUTPUT_INSTRUCTION, STRUCTURED_OUTPUT_TOOL } from '../src/structured.ts'
import { captureLocalResult } from '../src/activation.ts'
import type { LocalActivation } from '../src/activation.ts'
import { coldSettlementTerminal, finalColdEpoch, settlementNoticeCovers } from '../src/settlement-reconciliation.ts'

let seq = 0
function nextSeq(): SessionSeq {
  return SessionSeq(++seq)
}

function turnStart(turn: number, time: number): SessionEvent<'turn/start'> {
  return { type: 'turn/start', seq: nextSeq(), time, data: { turn } }
}

function stepStart(turn: number, step: number, time: number): SessionEvent<'step/start'> {
  return { type: 'step/start', seq: nextSeq(), time, data: { turn, step } }
}

function turnEnd(
  turn: number,
  time: number,
  kind: 'completed' | 'aborted' | 'interrupted' | 'error' | 'max-tokens' | 'blocked',
  failure: { message: string; code: string } = { message: 'boom', code: 'X' },
): SessionEvent<'turn/end'> {
  const reason: TurnEndReason = kind === 'completed' || kind === 'interrupted' || kind === 'max-tokens' || kind === 'blocked'
    ? { kind }
    : kind === 'aborted'
      ? { kind, reason: { kind: 'legacy' } }
      : { kind, error: failure }
  return { type: 'turn/end', seq: nextSeq(), time, data: { turn, reason } }
}

function assistantText(text: string, time: number): SessionEvent<'assistant/message'> {
  return {
    type: 'assistant/message',
    seq: nextSeq(),
    time,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        role: 'assistant',
        id: MessageId(`m-${seq}`),
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      },
    },
  }
}

function inboxInsert(time: number, text: string): SessionEvent<'agent/inbox/spliced'> {
  return {
    type: 'agent/inbox/spliced',
    seq: nextSeq(),
    time,
    data: {
      target: 'next-turn',
      start: 0,
      inserted: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })],
    },
  }
}

function inboxClaim(time: number): SessionEvent<'agent/inbox/spliced'> {
  return {
    type: 'agent/inbox/spliced',
    seq: nextSeq(),
    time,
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
  }
}

function userMessageEvent(time: number, source: MessageSource): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: nextSeq(),
    time,
    surfaceOp: 'append',
    data: createUserMessage({ content: [{ type: 'text', text: 'x' }], source }),
  }
}

function toolCall(name: string, callId: string, time: number, args = '{}', turn = 1, step = 1): SessionEvent<'tool/call'> {
  return { type: 'tool/call', seq: nextSeq(), time, data: { turn, step, callId: ToolCallId(callId), name, arguments: args } }
}

function toolResult(
  callId: string,
  time: number,
  isError = false,
  turn = 1,
  step = 1,
  errorCode?: string,
): SessionEvent<'tool/result'> {
  return {
    type: 'tool/result',
    seq: nextSeq(),
    time,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: {
        role: 'tool',
        id: MessageId(`tool-result-${seq}`),
        toolCallId: ToolCallId(callId),
        content: [{ type: 'text', text: isError ? 'failed' : 'ok' }],
        source: { kind: 'tool', callId: ToolCallId(callId) },
        ...isError ? { isError: true } : {},
      },
      ...errorCode === undefined ? {} : { error: { name: 'ToolError', code: errorCode } },
    },
  }
}

function requestHeader(time: number, toolNames: readonly string[]): SessionEvent<'request/header'> {
  return {
    type: 'request/header',
    seq: nextSeq(),
    time,
    data: {
      reason: 'initial',
      header: {
        config: { provider: 'mock', model: 'mock' },
        tools: toolNames.map(name => ({ name, description: name, parameters: {} })),
      },
    },
  }
}

/** Durable evidence of the capture contract in native or pure PTC mode. */
function structuredRequestEvidence(time: number, mode: 'native' | 'ptc'): SessionEvent[] {
  if (mode === 'native') return [requestHeader(time, [STRUCTURED_OUTPUT_TOOL])]
  const system: SessionEvent<'system/message'> = {
    type: 'system/message',
    seq: nextSeq(),
    time,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: createSystemMessage(`Base prompt\n${STRUCTURED_OUTPUT_INSTRUCTION}`),
    },
  }
  return [system, requestHeader(time + 0.1, ['run_code'])]
}

/** Capture the live account over exactly the events supplied to the cold fold. */
function liveSettlement(
  events: readonly SessionEvent[],
  options: { structuredRun?: boolean; captured?: unknown } = {},
) {
  const structured = options.structuredRun === true
    ? {
      acceptsInput: () => true,
      captured: () => options.captured === undefined ? undefined : { value: options.captured },
    }
    : undefined
  const activation = {
    kind: 'local',
    handle: { agent: { session: { snapshotEvents: () => events } } },
    outputStart: SessionLogOffset(0),
    structured,
    failureAt: undefined,
  } as LocalActivation
  return captureLocalResult(activation)
}

/** Assert the fields whose live and reconciled meanings must be identical. */
function expectLiveColdParity(
  events: readonly SessionEvent[],
  options: { structuredRun?: boolean; captured?: unknown } = {},
) {
  const live = liveSettlement(events, options)
  const cold = coldSettlementTerminal(events)
  expect(cold?.stopReason).toBe(live.stopReason)
  expect(cold?.structured).toEqual(live.structured)
  expect(cold?.toolNames).toEqual(live.toolNames)
  expect(cold?.attemptedToolNames).toEqual(live.attemptedToolNames)
  expect(cold?.failure).toEqual(live.failure)
  expect(cold?.diagnostic).toEqual(live.diagnostic)
  expect(cold?.abortCause).toEqual(live.abortCause)
  return { live, cold }
}

/** The epoch boundary a cold resume appends to the child's own log. */
function epochBoundary(time: number): SessionEvent<'session/end-seed'> {
  return { type: 'session/end-seed', seq: nextSeq(), time, data: {} }
}

/** One nested PTC-mode dispatch's durable settlement. */
function ptcDispatch(
  name: string,
  parentCallId: string,
  time: number,
  options: { isError?: boolean; args?: unknown; subCallId?: string; errorCode?: string } = {},
): SessionEvent<'tool/ptc-dispatch'> {
  return {
    type: 'tool/ptc-dispatch',
    seq: nextSeq(),
    time,
    data: {
      rootCallId: ToolCallId('run-code-root'),
      parentCallId: ToolCallId(parentCallId),
      subCallId: ToolCallId(options.subCallId ?? `${parentCallId}:ptc:1`),
      name,
      arguments: options.args ?? {},
      isError: options.isError ?? false,
      content: [{ type: 'text', text: options.isError === true ? 'failed' : 'ok' }],
      ...options.errorCode === undefined ? {} : { error: { name: 'ToolError', code: options.errorCode } },
    },
  }
}

/** One nested PTC call whose outcome has not committed. */
function ptcDispatchStart(
  name: string,
  parentCallId: string,
  time: number,
  subCallId = `${parentCallId}:ptc:1`,
): SessionEvent<'tool/ptc-dispatch-start'> {
  return {
    type: 'tool/ptc-dispatch-start',
    seq: nextSeq(),
    time,
    data: {
      rootCallId: ToolCallId('run-code-root'),
      parentCallId: ToolCallId(parentCallId),
      subCallId: ToolCallId(subCallId),
      name,
      arguments: {},
    },
  }
}

describe('coldSettlementTerminal', () => {
  it('has nothing to account for an empty suffix', () => {
    expect(coldSettlementTerminal([])).toBeUndefined()
  })

  it('reads a turn open at the log end as stopped mid-turn', () => {
    const terminal = coldSettlementTerminal([turnStart(1, 10)])
    expect(terminal?.stopReason).toBe('aborted')
    expect(terminal?.output).toBeUndefined()
  })

  it('reads a child that never opened a turn as stopped before it started', () => {
    const terminal = coldSettlementTerminal([inboxInsert(5, 'queued task')])
    expect(terminal?.stopReason).toBe('aborted')
  })

  it('maps an interrupted ending to a stopped account with its visible prefix', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      assistantText('partial answer', 11),
      turnEnd(1, 12, 'interrupted'),
    ])
    expect(terminal?.stopReason).toBe('aborted')
    expect(terminal?.output).toEqual([{ type: 'text', text: 'partial answer' }])
  })

  it('keeps a cleanly completed epoch completed', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      assistantText('done', 11),
      turnEnd(1, 12, 'completed'),
    ])
    expect(terminal?.stopReason).toBe('completed')
    expect(terminal?.output).toEqual([{ type: 'text', text: 'done' }])
  })

  it('reads follow-up input no turn claimed as stopped work, not completion', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      turnEnd(1, 12, 'completed'),
      inboxInsert(13, 'follow-up nobody ran'),
    ])
    expect(terminal?.stopReason).toBe('aborted')
  })

  it('does not mistake the loop own inbox claim for unrun input', () => {
    const terminal = coldSettlementTerminal([
      inboxInsert(9, 'task'),
      turnStart(1, 10),
      inboxClaim(10),
      turnEnd(1, 12, 'completed'),
    ])
    expect(terminal?.stopReason).toBe('completed')
  })

  it('matches live settlement when a later turn claims previously pending input', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      turnEnd(1, 11, 'completed'),
      inboxInsert(12, 'follow-up'),
      turnStart(2, 13),
      inboxClaim(13.1),
      stepStart(2, 1, 13.2),
      turnEnd(2, 14, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events)
    expect(live.stopReason).toBe('completed')
    expect(cold?.stopReason).toBe('completed')
  })

  it('maps the remaining terminal kinds without crediting success', () => {
    expect(coldSettlementTerminal([turnStart(1, 1), turnEnd(1, 2, 'max-tokens')])?.stopReason).toBe('max-tokens')
    expect(coldSettlementTerminal([turnStart(1, 1), turnEnd(1, 2, 'error')])?.stopReason).toBe('error')
    expect(coldSettlementTerminal([turnStart(1, 1), turnEnd(1, 2, 'blocked')])?.stopReason).toBe('refusal')
    expect(coldSettlementTerminal([turnStart(1, 1), turnEnd(1, 2, 'aborted')])?.stopReason).toBe('aborted')
  })

  it('carries the recorded failure detail a restarted process would otherwise drop', () => {
    const terminal = coldSettlementTerminal([turnStart(1, 1), turnEnd(1, 2, 'error')])

    expect(terminal?.diagnostic).toBe('boom (X)')
    expect(terminal?.failure).toEqual({ message: 'boom', code: 'X' })
  })

  it('carries the cancel cause so the notice can name who stopped the child', () => {
    const cancelled = coldSettlementTerminal([turnStart(1, 1), turnEnd(1, 2, 'aborted')])

    expect(cancelled?.abortCause).toEqual({ kind: 'legacy' })
  })

  it('leaves the cancel cause absent when the process died without closing the turn', () => {
    // An open turn and an interrupted marker both mean the owning process
    // ended; neither names a canceller, so the notice must not invent one.
    expect(coldSettlementTerminal([turnStart(1, 1)])?.abortCause).toBeUndefined()
    expect(coldSettlementTerminal([turnStart(1, 1), turnEnd(1, 2, 'interrupted')])?.abortCause).toBeUndefined()
  })

  it('recovers the first successful structured capture and tool activity in request order', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall('read', 'read-1', 11),
      toolResult('read-1', 12),
      toolCall('read', 'read-2', 13),
      toolResult('read-2', 14),
      toolCall(STRUCTURED_OUTPUT_TOOL, 'capture-1', 15, JSON.stringify({ answer: 42, note: 'done' })),
      toolResult('capture-1', 16),
      turnEnd(1, 17, 'completed'),
    ])

    expect(terminal?.structured).toEqual({ answer: 42, note: 'done' })
    expect(terminal?.toolNames).toEqual(['read', STRUCTURED_OUTPUT_TOOL])
  })

  it('rejects failed structured results without recording them as successful activity', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall(STRUCTURED_OUTPUT_TOOL, 'capture-failed', 11, JSON.stringify({ answer: 1 })),
      toolResult('capture-failed', 12, true),
      turnEnd(1, 13, 'completed'),
    ])

    expect(terminal?.structured).toBeUndefined()
    expect(terminal?.toolNames).toBeUndefined()
  })

  it('keeps an accepted capture when the epoch later stops without a completed turn', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall(STRUCTURED_OUTPUT_TOOL, 'capture-open', 11, JSON.stringify({ answer: 7 })),
      toolResult('capture-open', 12),
    ])

    expect(terminal?.stopReason).toBe('aborted')
    expect(terminal?.structured).toEqual({ answer: 7 })
  })

  it('keeps a recorded failure when unrun input arrived after the failing turn', () => {
    // A quota failure returns the child's claimed input to its queue, so the
    // log ends with an insertion no turn ever claimed. That insertion reports
    // work the failure already accounted for; it must not overwrite the
    // failure with a bare cancellation, or the same route gets reused.
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      assistantText('working', 11),
      turnEnd(1, 12, 'error', { message: 'quota exhausted', code: 'QUOTA' }),
      inboxInsert(13, 'input the failure returned'),
    ]
    const terminal = coldSettlementTerminal(events)
    expectLiveColdParity(events)

    expect(terminal?.stopReason).toBe('error')
    expect(terminal?.failure).toEqual({ message: 'quota exhausted', code: 'QUOTA' })
    expect(terminal?.diagnostic).toBe('quota exhausted (QUOTA)')
  })

  it.each([
    ['max-tokens', 'max-tokens'],
    ['blocked', 'refusal'],
    ['aborted', 'aborted'],
    ['interrupted', 'aborted'],
  ] as const)('keeps a %s ending when unrun input arrived after it', (kind, expected) => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      assistantText('working', 11),
      turnEnd(1, 12, kind),
      inboxInsert(13, 'input nobody claimed'),
    ])

    expect(terminal?.stopReason).toBe(expected)
  })

  it('turns a clean ending into stopped work when input was never run', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      assistantText('finished', 11),
      turnEnd(1, 12, 'completed'),
      inboxInsert(13, 'input nobody claimed'),
    ])

    expect(terminal?.stopReason).toBe('aborted')
  })

  it('accounts a rejected turn by its own recorded refusal', () => {
    // The pre-step rejection claimed input and never entered a step, so the
    // consumed-work fold has no accounting turn for it. The turn's own recorded
    // ending still says the work was declined rather than stopped.
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      inboxClaim(11),
      turnEnd(1, 12, 'blocked'),
    ])

    expect(terminal?.stopReason).toBe('refusal')
  })
})

describe('live/cold structured settlement parity', () => {
  it('reports an error when a nested PTC capture succeeds but run_code fails', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      ...structuredRequestEvidence(10.2, 'ptc'),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch(STRUCTURED_OUTPUT_TOOL, 'program-1', 12, { args: { answer: 12 } }),
      toolResult('program-1', 13, true, 1, 1, 'CODE_RUN_FAILED'),
      assistantText('outer code failed', 13.5),
      turnEnd(1, 14, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events, { structuredRun: true })
    expect(live.stopReason).toBe('error')
    expect(cold?.stopReason).toBe('error')
    expect(cold?.structured).toBeUndefined()
    expect(cold?.attemptedToolNames).toEqual([STRUCTURED_OUTPUT_TOOL, 'run_code'])
  })

  it('reports an error when a native capture has an authoritative failed result', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      ...structuredRequestEvidence(10.2, 'native'),
      toolCall(STRUCTURED_OUTPUT_TOOL, 'capture-1', 11, JSON.stringify({ answer: 1 })),
      toolResult('capture-1', 12, true, 1, 1, 'CAPTURE_REJECTED'),
      turnEnd(1, 13, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events, { structuredRun: true })
    expect(live.stopReason).toBe('error')
    expect(cold?.stopReason).toBe('error')
    expect(cold?.structured).toBeUndefined()
  })

  it.each(['native', 'ptc'] as const)('reports an error when a %s structured run never captures', (mode) => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      ...structuredRequestEvidence(10.2, mode),
      assistantText('plain prose instead of a capture', 11),
      turnEnd(1, 12, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events, { structuredRun: true })
    expect(live.stopReason).toBe('error')
    expect(cold?.stopReason).toBe('error')
    expect(cold?.structured).toBeUndefined()
  })

  it('does not invent a structured obligation for a plain run_code epoch', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      requestHeader(10.2, ['run_code']),
      toolCall('run_code', 'program-1', 11),
      toolResult('program-1', 12, true, 1, 1, 'CODE_RUN_FAILED'),
      toolCall(STRUCTURED_OUTPUT_TOOL, 'unknown-tool', 12.5),
      toolResult('unknown-tool', 12.6, true, 1, 1, 'UNKNOWN_TOOL'),
      turnEnd(1, 13, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events)
    expect(live.stopReason).toBe('completed')
    expect(cold?.stopReason).toBe('completed')
    expect(cold?.structured).toBeUndefined()
    expect(cold?.attemptedToolNames).toEqual(['run_code', STRUCTURED_OUTPUT_TOOL])
  })

  it('pairs a reused run_code call id with the result from its own step', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      ...structuredRequestEvidence(10.2, 'ptc'),
      toolCall('run_code', 'shared', 11, '{}', 1, 1),
      ptcDispatch(STRUCTURED_OUTPUT_TOOL, 'shared', 12, {
        args: { answer: 'failed program' }, subCallId: 'shared:ptc:1',
      }),
      toolResult('shared', 13, true, 1, 1, 'CODE_RUN_FAILED'),
      stepStart(1, 2, 13.5),
      toolCall('run_code', 'shared', 14, '{}', 1, 2),
      ptcDispatch(STRUCTURED_OUTPUT_TOOL, 'shared', 15, {
        args: { answer: 'accepted program' }, subCallId: 'shared:ptc:2',
      }),
      toolResult('shared', 16, false, 1, 2),
      turnEnd(1, 17, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events, {
      structuredRun: true,
      captured: { answer: 'accepted program' },
    })
    expect(live.stopReason).toBe('completed')
    expect(cold?.stopReason).toBe('completed')
    expect(cold?.structured).toEqual({ answer: 'accepted program' })
  })
})

describe('live/cold attempted tool parity', () => {
  it.each([
    'INVALID_ARGS',
    'TOOL_NOT_STARTED',
    'ABORTED_BEFORE_DISPATCH',
    'APPROVAL_REJECTED',
    'APPROVAL_CANCELLED',
    'APPROVAL_UNAVAILABLE',
  ])('excludes the explicit pre-dispatch code %s', (errorCode) => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      toolCall('write', 'write-1', 11),
      toolResult('write-1', 12, true, 1, 1, errorCode),
      turnEnd(1, 13, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events)
    expect(live.attemptedToolNames).toBeUndefined()
    expect(cold?.attemptedToolNames).toBeUndefined()
  })

  it('keeps failed and unresolved native work but excludes explicit pre-dispatch outcomes', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      toolCall('write', 'write-1', 11),
      toolResult('write-1', 12, true, 1, 1, 'WRITE_FAILED'),
      toolCall('read', 'read-1', 13),
      toolResult('read-1', 14, true, 1, 1, 'INVALID_ARGS'),
      toolCall('bash', 'bash-1', 15),
      toolResult('bash-1', 16, true, 1, 1, 'ABORTED_BEFORE_DISPATCH'),
      toolCall('glob', 'glob-1', 17),
      toolResult('glob-1', 18, true, 1, 1, 'TOOL_OUTCOME_UNKNOWN'),
      toolCall('office', 'office-1', 19),
      toolResult('office-1', 20, true, 1, 1, 'TOOL_CONTEXT_UNAVAILABLE'),
      toolCall('edit', 'edit-without-result', 21),
      turnEnd(1, 22, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events)
    expect(live.toolNames).toBeUndefined()
    expect(live.attemptedToolNames).toEqual(['write', 'glob', 'office', 'edit'])
    expect(cold?.attemptedToolNames).toEqual(live.attemptedToolNames)
  })

  it('applies the same dispatch evidence rules to nested PTC tools', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch('read', 'program-1', 12, {
        isError: true, errorCode: 'INVALID_ARGS', subCallId: 'program-1:ptc:1',
      }),
      ptcDispatch('write', 'program-1', 13, {
        isError: true, errorCode: 'WRITE_FAILED', subCallId: 'program-1:ptc:2',
      }),
      ptcDispatch('bash', 'program-1', 14, {
        isError: true, errorCode: 'APPROVAL_REJECTED', subCallId: 'program-1:ptc:3',
      }),
      toolResult('program-1', 15),
      turnEnd(1, 16, 'completed'),
    ]

    const { live, cold } = expectLiveColdParity(events)
    expect(live.toolNames).toEqual(['run_code'])
    expect(live.attemptedToolNames).toEqual(['write', 'run_code'])
    expect(cold?.attemptedToolNames).toEqual(live.attemptedToolNames)
  })

  it('retains native and nested PTC calls whose results are missing', () => {
    const events = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      toolCall('run_code', 'program-1', 11),
      ptcDispatchStart('write', 'program-1', 12),
      turnEnd(1, 13, 'interrupted'),
    ]

    const { live, cold } = expectLiveColdParity(events)
    expect(live.stopReason).toBe('aborted')
    expect(live.attemptedToolNames).toEqual(['run_code', 'write'])
    expect(cold?.attemptedToolNames).toEqual(live.attemptedToolNames)
  })
})

describe('finalColdEpoch', () => {
  it('returns only the events after the last epoch boundary', () => {
    const epoch = finalColdEpoch([
      turnStart(1, 10),
      turnEnd(1, 11, 'completed'),
      epochBoundary(12),
      turnStart(2, 13),
      turnEnd(2, 14, 'error'),
    ])

    expect(epoch.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
  })

  it('restores a suffix without reviving a checkpoint prefix accepted capture', () => {
    const prefix = [
      turnStart(1, 10),
      stepStart(1, 1, 10.1),
      ...structuredRequestEvidence(10.2, 'native'),
      toolCall(STRUCTURED_OUTPUT_TOOL, 'old-capture', 11, JSON.stringify({ answer: 'old' })),
      toolResult('old-capture', 12),
      turnEnd(1, 13, 'completed'),
    ]
    const suffix = [
      turnStart(2, 20),
      stepStart(2, 1, 20.1),
      requestHeader(20.2, ['read']),
      turnEnd(2, 21, 'completed'),
    ]
    const restored = finalColdEpoch([...prefix, epochBoundary(14), ...suffix])

    expect(restored).toEqual(suffix)
    expect(coldSettlementTerminal(restored)).toEqual(coldSettlementTerminal(suffix))
    expect(coldSettlementTerminal(restored)?.structured).toBeUndefined()
    expect(coldSettlementTerminal(restored)?.stopReason).toBe('completed')
  })

  it('still reports the epoch a resume never re-ran, up to its own boundary', () => {
    const epoch = finalColdEpoch([
      turnStart(1, 10),
      turnEnd(1, 11, 'completed'),
      epochBoundary(12),
      inboxInsert(13, 'accepted but never run'),
    ])

    // The resumed epoch produced nothing, so the work still owed an account is
    // the one before its boundary. The boundary itself stays outside the slice:
    // its later time would otherwise put that account past a delivered notice.
    expect(epoch.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
  })

  it('reports nothing for a child that never opened a turn', () => {
    expect(finalColdEpoch([inboxInsert(5, 'never started')])).toEqual([])
  })

  it('keeps the whole child log while no boundary exists', () => {
    const events = [turnStart(1, 10), turnEnd(1, 11, 'completed')]

    expect(finalColdEpoch(events)).toEqual(events)
  })
})

describe('coldSettlementTerminal over a PTC-mode epoch', () => {
  it('credits a nested tool whose dispatch succeeded', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch('write', 'program-1', 12, { args: { path: 'a.txt' } }),
      ptcDispatch('read', 'program-1', 13, { subCallId: 'program-1:ptc:2' }),
      toolResult('program-1', 14),
      turnEnd(1, 15, 'completed'),
    ])

    expect(terminal?.toolNames).toEqual(['write', 'read', 'run_code'])
  })

  it('records implementation work when the enclosing program failed', () => {
    // The nested write already changed the workspace; only the program wrapper
    // failed. Dropping it would report that the child changed nothing.
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch('write', 'program-1', 12),
      toolResult('program-1', 13, true),
      turnEnd(1, 14, 'error'),
    ])

    expect(terminal?.toolNames).toEqual(['write'])
  })

  it('excludes a nested tool whose own dispatch failed', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch('write', 'program-1', 12, { isError: true }),
      toolResult('program-1', 13),
      turnEnd(1, 14, 'completed'),
    ])

    // Only the enclosing program settled successfully; the nested write did not.
    expect(terminal?.toolNames).toEqual(['run_code'])
  })

  it('recovers a nested structured capture once its enclosing program succeeded', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch(STRUCTURED_OUTPUT_TOOL, 'program-1', 12, { args: { answer: 12 } }),
      toolResult('program-1', 13),
      turnEnd(1, 14, 'completed'),
    ])

    expect(terminal?.structured).toEqual({ answer: 12 })
  })

  it('discards a nested structured capture whose enclosing program failed', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch(STRUCTURED_OUTPUT_TOOL, 'program-1', 12, { args: { answer: 12 } }),
      toolResult('program-1', 13, true),
      turnEnd(1, 14, 'error'),
    ])

    expect(terminal?.structured).toBeUndefined()
  })

  it('discards a nested structured capture whose program never committed a result', () => {
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall('run_code', 'program-1', 11),
      ptcDispatch(STRUCTURED_OUTPUT_TOOL, 'program-1', 12, { args: { answer: 12 } }),
    ])

    expect(terminal?.structured).toBeUndefined()
    expect(terminal?.stopReason).toBe('aborted')
  })

  it('ignores capture arguments that are not a plain object', () => {
    // A malformed native call and a scalar nested argument both describe no
    // result, so neither may stand in as the epoch's structured output.
    const terminal = coldSettlementTerminal([
      turnStart(1, 10),
      toolCall(STRUCTURED_OUTPUT_TOOL, 'broken', 11, 'not json'),
      toolResult('broken', 12),
      toolCall('run_code', 'program-1', 13, '{}', 1, 1),
      ptcDispatch(STRUCTURED_OUTPUT_TOOL, 'program-1', 14, { args: 7 }),
      toolResult('program-1', 15),
      turnEnd(1, 16, 'completed'),
    ])

    expect(terminal?.structured).toBeUndefined()
  })
})

describe('settlementNoticeCovers', () => {
  const childId = 'child-1' as SessionId
  const notice = (time: number, sender: SessionId = childId) => userMessageEvent(time, {
    kind: 'subagent-settled', form: 'notice', summary: 'settled', senderSessionId: sender,
  })

  it('covers only a notice at or after the child last event', () => {
    expect(settlementNoticeCovers([notice(20)], childId, 15)).toBe(true)
    expect(settlementNoticeCovers([notice(20)], childId, 25)).toBe(false)
  })

  it('ignores notices naming a different child and other user messages', () => {
    const other = notice(30, 'child-2' as SessionId)
    const human = userMessageEvent(30, { kind: 'user' })
    expect(settlementNoticeCovers([other, human], childId, 15)).toBe(false)
  })
})
