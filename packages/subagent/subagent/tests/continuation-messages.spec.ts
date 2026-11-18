import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ToolCallId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createSettlementMessage } from '../src/continuation-messages.ts'

const childId = brandString<SessionId>('settled-child')
const childName = 'reviewer/checker'
const summary = { type: 'text', text: `Background subagent ${childName} finished and will do no further work unless you send it more.` }
const reasoning: ContentBlock = { type: 'reasoning', text: 'private child reasoning' }
const toolCall: ContentBlock = { type: 'tool-call', id: brandString<ToolCallId>('child-call'), name: 'read', arguments: '{}' }

describe('settlement attribution', () => {
  it.each(['completed', 'aborted', 'max-tokens', 'refusal', 'error'] as const)(
    'records the exact %s stop reason without changing model content', (stopReason) => {
      const terminal = { stopReason, output: [{ type: 'text' as const, text: '  answer\n' }] }
      const message = createSettlementMessage(childId, childName, terminal)
      expect(message.source).toMatchObject({
        kind: 'subagent-settled', form: 'notice',
        senderSessionId: childId, stopReason,
      })
      expect(message.content.slice(1)).toEqual([
        { type: 'text', text: 'Its closing message:' },
        ...terminal.output,
      ])
    },
  )

  it('retains structured failure and composition attribution without changing model content', () => {
    const failure = { message: 'upstream quota exhausted', code: 'QUOTA', status: 502 }
    const modelRoute = { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
    const message = createSettlementMessage(childId, childName, {
      stopReason: 'error', output: [], failure, diagnostic: 'upstream quota exhausted (QUOTA, HTTP 502)',
    }, true, false, { agentPreset: 'crew-worker', modelRoute })

    expect(message.source).toMatchObject({
      kind: 'subagent-settled', senderSessionId: childId, agentPreset: 'crew-worker', modelRoute, failure,
    })
    expect(message.content).toEqual([
      { type: 'text', text: `Background subagent ${childName} failed before it finished.` },
      { type: 'text', text: 'It left no closing message.' },
      { type: 'text', text: 'upstream quota exhausted (QUOTA, HTTP 502)' },
    ])
  })

  it('preserves historical notices without inferring missing attribution from English', () => {
    const source = { kind: 'subagent-settled' as const, form: 'notice' as const,
      summary: 'Historical runtime summary', senderSessionId: childId }
    const content = [{ type: 'text' as const, text: 'Background subagent settled-child finished.' }]
    const message = createUserMessage({ source, content })
    expect(message.source).toEqual(source)
    expect(message.source).not.toHaveProperty('stopReason')
    expect(message.source).not.toHaveProperty('structured')
    expect(message.source).not.toHaveProperty('toolNames')
    expect(message.source).not.toHaveProperty('attemptedToolNames')
    expect(message.content).toEqual(content)
  })
})

describe('continuable settlement content', () => {
  it.each([
    ['reasoning before the answer', [reasoning, { type: 'text', text: 'answer' }]],
    ['a tool call after the answer', [{ type: 'text', text: 'answer' }, toolCall]],
  ] satisfies [string, ContentBlock[]][])('reports only the closing text with %s', (_label, output) => {
    const original = structuredClone(output)
    const message = createSettlementMessage(childId, childName, { stopReason: 'completed', output })

    expect(message.role).toBe('user')
    expect(message.content).toEqual([
      summary,
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text: 'answer' },
    ])
    expect(output).toEqual(original)
  })

  it.each([
    ['empty output', []],
    ['reasoning-only output', [reasoning]],
    ['empty text', [{ type: 'text', text: '' }]],
  ] satisfies [string, ContentBlock[]][])('reports no closing message for %s', (_label, output) => {
    const message = createSettlementMessage(childId, childName, { stopReason: 'completed', output })

    expect(message.content).toEqual([
      summary,
      { type: 'text', text: 'It left no closing message.' },
    ])
  })

  it('names the spent output budget when the last turn committed nothing visible', () => {
    const message = createSettlementMessage(childId, childName, {
      stopReason: 'max-tokens',
      output: [],
      budget: { turnEnd: 'max-tokens', toolCalls: 0, textChars: 0, largestReasoningChars: 122_686 },
    })

    expect(message.content).toEqual([
      { type: 'text', text: `Background subagent ${childName} hit its output token limit before it finished.` },
      { type: 'text', text: 'It left no closing message.' },
      {
        type: 'text',
        text: 'It ended turn max-tokens with 122,686 characters of reasoning in one block and no visible output; '
          + 'the constraint that stopped it was output budget, not the size of the task.',
      },
    ])
  })

  it.each([
    ['visible text', { turnEnd: 'max-tokens', toolCalls: 0, textChars: 40, largestReasoningChars: 900 }],
    ['a tool call', { turnEnd: 'max-tokens', toolCalls: 1, textChars: 0, largestReasoningChars: 900 }],
  ])('omits the budget diagnosis when the last turn emitted %s', (_label, budget) => {
    const message = createSettlementMessage(childId, childName, { stopReason: 'max-tokens', output: [], budget })

    expect(message.content).toEqual([
      { type: 'text', text: `Background subagent ${childName} hit its output token limit before it finished.` },
      { type: 'text', text: 'It left no closing message.' },
    ])
  })

  it('names the ceiling without a recorded reasoning block', () => {
    const message = createSettlementMessage(childId, childName, {
      stopReason: 'max-tokens',
      output: [],
      budget: { turnEnd: 'max-tokens', toolCalls: 0, textChars: 0, largestReasoningChars: 0 },
    })

    expect(message.content.at(-1)).toEqual({
      type: 'text',
      text: 'It ended turn max-tokens with no visible output; the constraint that stopped it was output budget, not the size of the task.',
    })
  })

  it.each(['aborted', 'error', 'blocked', 'completed'])(
    'omits the budget diagnosis for a %s turn, which did not run out of output',
    (turnEnd) => {
      const message = createSettlementMessage(childId, childName, {
        stopReason: 'aborted',
        output: [],
        budget: { turnEnd, toolCalls: 0, textChars: 0, largestReasoningChars: 90_000 },
      })

      expect(message.content).toEqual([
        { type: 'text', text: `Background subagent ${childName} was stopped before it finished.` },
        { type: 'text', text: 'It left no closing message.' },
      ])
    },
  )

  it.each([
    [{ kind: 'user' } as const, 'by a person writing in its own session'],
    [{ kind: 'disposed' } as const, 'when its runtime was disposed'],
    [{ kind: 'hook', reason: 'denied' } as const, 'by a hook'],
  ])('names the %s cancel cause, because the parent’s next move differs', (abortCause, phrase) => {
    const message = createSettlementMessage(childId, childName, { stopReason: 'aborted', output: [], abortCause })

    expect(message.content[0]).toEqual({
      type: 'text',
      text: `Background subagent ${childName} was stopped before it finished, ${phrase}.`,
    })
  })

  it('keeps the neutral stop line when the cancel cause is absent or legacy', () => {
    const legacy = createSettlementMessage(childId, childName, {
      stopReason: 'aborted', output: [], abortCause: { kind: 'legacy' },
    })
    const absent = createSettlementMessage(childId, childName, { stopReason: 'aborted', output: [] })

    expect(legacy.content).toEqual(absent.content)
    expect(absent.content[0]).toEqual({
      type: 'text', text: `Background subagent ${childName} was stopped before it finished.`,
    })
  })

  it('reports a failure detail alongside the closing text', () => {
    const message = createSettlementMessage(childId, childName, {
      stopReason: 'error',
      output: [{ type: 'text', text: 'partial work' }],
      diagnostic: 'upstream returned 429: user concurrency limit exceeded (RATE_LIMIT)',
    })

    expect(message.content).toEqual([
      { type: 'text', text: `Background subagent ${childName} failed before it finished.` },
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text: 'partial work' },
      { type: 'text', text: 'upstream returned 429: user concurrency limit exceeded (RATE_LIMIT)' },
    ])
  })

  it('preserves text block order and bytes around omitted reasoning and tool calls', () => {
    const first: ContentBlock = { type: 'text', text: '  first\n' }
    const second: ContentBlock = { type: 'text', text: '\n第二段  ' }
    const message = createSettlementMessage(childId, childName, {
      stopReason: 'completed',
      output: [reasoning, first, toolCall, second],
    })

    expect(message.content).toEqual([
      summary,
      { type: 'text', text: 'Its closing message:' },
      first,
      second,
    ])
  })
})

it('includes closing text alongside structured results and diagnostics', () => {
  const message = createSettlementMessage(childId, childName, {
    stopReason: 'completed', output: [{ type: 'text', text: 'final answer' }],
    structured: { answer: 42 }, toolNames: ['read', 'structured_output'], attemptedToolNames: ['read', 'write'],
    diagnostic: 'safe diagnostic',
  })
  expect(message.source).toMatchObject({
    structured: { answer: 42 }, toolNames: ['read', 'structured_output'], attemptedToolNames: ['read', 'write'],
  })
  expect(message.content).toEqual([
    summary,
    { type: 'text', text: 'Its closing message:' },
    { type: 'text', text: 'final answer' },
    { type: 'text', text: 'Structured result: {"answer":42}' },
    { type: 'text', text: 'safe diagnostic' },
  ])
})

it('omits the closing text after the child messaged its parent, keeping structured results and diagnostics', () => {
  const message = createSettlementMessage(childId, childName, {
    stopReason: 'completed', output: [{ type: 'text', text: 'final answer, restated' }],
    structured: { answer: 42 }, diagnostic: 'safe diagnostic',
  }, true, true)
  expect(message.source).toMatchObject({ structured: { answer: 42 } })
  expect(message.content).toEqual([
    summary,
    { type: 'text', text: 'It sent you a message just before finishing, so its closing message is omitted.' },
    { type: 'text', text: 'Structured result: {"answer":42}' },
    { type: 'text', text: 'safe diagnostic' },
  ])
})
