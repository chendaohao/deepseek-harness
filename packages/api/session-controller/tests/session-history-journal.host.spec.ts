/** Raw Session journal transport and message-aligned pagination coverage. */

import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { LlmAttemptId, ToolCallId, createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import { SessionHistoryController } from '../src/history/follow.ts'
import type { SessionHistoryControllerOptions } from '../src/history/follow.ts'
import { HistoryController } from '../src/history/controller.ts'
import { WebController } from '../src/web/controller.ts'
import type {
  SessionAssistantCursor, SessionFollowFrame, SessionFollowRequest, SessionPage, SessionWireEvent,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { createSessionTestController, createSessionTestRemote, installSessionReadTestServices } from './test-remote.ts'

type CheckpointSource = Extract<MessageSource, { readonly kind: 'compact-checkpoint' }>

/** Build a typed checkpoint source for a journal fixture without owning compaction. */
function checkpointSource(compactionId: string): CheckpointSource {
  return { kind: 'compact-checkpoint', compactionId: compactionId as CheckpointSource['compactionId'] }
}
/** Append a production-shaped human prompt to the session surface. */
function appendUserText(session: Session, text: string): SessionEvent {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

/** Append a production-shaped assistant message to the session surface. */
function appendAssistantText(session: Session, text: string, step: number, turn = 1): SessionEvent {
  return session.append('assistant/message', {
    turn,
    step,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    }),
    stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: [text] }],
  }, { surfaceOp: 'append' })
}

function assistantTextChunk(
  attemptId: AssistantStreamFrame['attemptId'],
  revision: number,
  index: number,
): AssistantStreamFrame {
  return {
    type: 'chunk', attemptId, revision, index,
    time: revision, chunk: { type: 'text-delta', index: 0, text: `chunk-${index}` },
  }
}

/**
 * Append a plugin-owned log-only event. The host proxy is projection-only, so it
 * declares no compaction vocabulary; the cast writes the real event shape without
 * depending on the owning package.
 */
function appendExtension(session: Session, type: string, data: unknown): SessionEvent {
  return (session.append as unknown as (type: string, data: unknown) => SessionEvent)(type, data)
}

async function harness(): Promise<{ ctx: Context }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await installSessionReadTestServices(ctx)
  return { ctx }
}

/** Initialize the independent snapshot owner and Web aggregation for direct journal tests. */
async function controllers(
  ctx: Context,
  followOptions?: SessionHistoryControllerOptions,
): Promise<{ history: HistoryController; web: WebController }> {
  const history = new HistoryController(ctx)
  return {
    history,
    web: new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() }, followOptions),
  }
}

/** Drain one Session follow until `count` event frames arrive. */
async function collect(
  iterable: AsyncIterable<SessionFollowFrame>,
  count: number,
  abort: AbortController,
): Promise<SessionFollowFrame[]> {
  const frames: SessionFollowFrame[] = []
  for await (const frame of iterable) {
    frames.push(frame)
    if (frames.filter(candidate => candidate.type === 'event').length >= count) abort.abort()
  }
  return frames
}

/** Open follow and wait until its cursor is fixed before appending fixtures. */
async function openFollow(
  web: WebController,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<AsyncIterable<SessionFollowFrame>> {
  const iterator = web.follow({
    address: { kind: 'session', sessionId },
  }, signal)[Symbol.asyncIterator]()
  await expect(iterator.next()).resolves.toMatchObject({
    done: false,
    value: { type: 'snapshot' },
  })
  return { [Symbol.asyncIterator]: () => iterator }
}

/** Abort one follow and await both its iterator and owning Context teardown. */
async function disposeFollow(
  ctx: Context,
  iterator: AsyncIterator<SessionFollowFrame>,
  abort: AbortController,
): Promise<void> {
  abort.abort()
  await iterator.return?.()
  await ctx.fiber.dispose()
}

/** Read scalar v2 page records for assertions over the logical journal. */
function pageEvents(page: SessionPage): SessionWireEvent[] {
  return page.records.map(record => record.event)
}

describe('Session history raw journal', () => {
  it('opens an empty opted-in Assistant baseline before any live attempt exists', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const { web } = await controllers(ctx)
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'snapshot', assistantStream: { revision: 0 } },
    })
    abort.abort()
    await iterator.next()
    await ctx.fiber.dispose()
  })

  it('filters foreign and opening-baseline frames buffered during the source observation', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const originalObserve = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return originalObserve(...args)
    })
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()
    const opening = iterator.next()
    await entered.promise

    const attemptId = LlmAttemptId('buffered-opening-attempt')
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
    })
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'chunk', attemptId, revision: 2, index: 0,
        time: 2, chunk: { type: 'text-delta', index: 0, text: 'buffered' },
      },
    })
    const foreign = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    ctx.emit('agent/assistant-stream', {
      agent: { id: foreign.id, session: foreign, status: 'running', ctx } as Agent,
      frame: {
        type: 'start', attemptId: LlmAttemptId('foreign-attempt'), revision: 1, turn: 1, step: 1,
      },
    })
    release.resolve(undefined)
    await expect(opening).resolves.toMatchObject({
      done: false,
      value: { type: 'snapshot', assistantStream: { revision: 2 } },
    })

    const next = iterator.next()
    const durable = session.append('turn/start', { turn: 1 })
    await expect(next).resolves.toEqual({ done: false, value: { type: 'event', event: durable } })
    abort.abort()
    await iterator.next()
    observe.mockRestore()
    await ctx.fiber.dispose()
  })

  it('opens an opted-in assistant baseline and preserves mixed live FIFO order', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const attemptId = LlmAttemptId('live-follow-attempt')
    const emit = (frame: AssistantStreamFrame): void => {
      ctx.emit('agent/assistant-stream', { agent, frame })
    }
    emit({
      type: 'start', attemptId, revision: 1,
      turn: 1, step: 1,
    })
    const firstChunk = { type: 'text-delta', index: 0, text: 'a' } as const
    emit({
      type: 'chunk', attemptId, revision: 2, index: 0,
      time: 1, chunk: firstChunk,
    })
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: {
        type: 'snapshot',
        assistantStream: {
          revision: 2,
          activeAttempt: {
            attemptId,
            startedAfterSeq: -1,
            turn: 1,
            step: 1,
            nextIndex: 1,
            stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['a'] }],
          },
        },
      },
    })
    const nextFrame: AssistantStreamFrame = {
      type: 'chunk', attemptId, revision: 3, index: 1,
      time: 2, chunk: { type: 'text-delta', index: 0, text: 'b' },
    }
    emit(nextFrame)
    const message = appendAssistantText(session, 'ab', 1)
    const endFrame: AssistantStreamFrame = {
      type: 'end', attemptId, revision: 4, index: 2,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: message.seq },
    }
    emit(endFrame)

    await expect(iterator.next()).resolves.toEqual({
      done: false, value: { type: 'assistant-stream', frame: nextFrame },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: false, value: { type: 'event', event: message },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: false, value: { type: 'assistant-stream', frame: endFrame },
    })
    abort.abort()
    await iterator.next()
    await ctx.fiber.dispose()
  })

  it('sends the live attempt prefix only to an ordinary opening, not a continuation', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
    })
    const attemptId = LlmAttemptId('assistant-continuation-metadata')
    const abort = new AbortController()
    const emit = (frame: AssistantStreamFrame): void => {
      ctx.emit('agent/assistant-stream', { agent, frame })
    }
    emit({ type: 'start', attemptId, revision: 1, turn: 1, step: 1 })
    emit({ type: 'chunk', attemptId, revision: 2, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: 'a' } })

    // An ordinary opening carries the compact prefix: a caller with no held
    // window has nothing else to rebuild the streaming text from.
    const ordinary = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()
    try {
      const opening = await ordinary.next()
      expect(opening).toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          assistantStream: {
            activeAttempt: { attemptId, nextIndex: 1, stream: [{ type: 'text-chunks', texts: ['a'] }] },
          },
        },
      })
    } finally {
      await ordinary.return?.()
    }

    // A continuation caller holds those durable events. The prefix is content
    // it can rebuild, so repeating it costs bytes and an expansion it discards;
    // only the cursor metadata it needs to accept later frames is sent.
    const continued = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
      afterSeq: -1,
    }, abort.signal)[Symbol.asyncIterator]()
    try {
      const opening = await continued.next()
      expect(opening).toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          continued: true,
          assistantStream: {
            revision: 2,
            activeAttempt: { attemptId, startedAfterSeq: -1, turn: 1, step: 1, nextIndex: 1, stream: [] },
          },
        },
      })
    } finally {
      abort.abort()
      await continued.return?.()
      await ctx.fiber.dispose()
    }
  })

  it('keeps the first chunk immediate and batches later chunks before the attempt end', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
    })
    const attemptId = LlmAttemptId('assistant-batch-attempt')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()
    const emit = (frame: AssistantStreamFrame): void => {
      ctx.emit('agent/assistant-stream', { agent, frame })
    }

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      const start: AssistantStreamFrame = {
        type: 'start', attemptId, revision: 1, turn: 1, step: 1,
      }
      emit(start)
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: 'assistant-stream', frame: { ...start, startedAfterSeq: -1 } },
      })
      const first = assistantTextChunk(attemptId, 2, 0)
      emit(first)
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream', frame: first },
      })

      const batched = [1, 2, 3].map(index => assistantTextChunk(attemptId, index + 2, index))
      for (const frame of batched) emit(frame)
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream-batch', frames: batched },
      })

      const pending = assistantTextChunk(attemptId, 6, 4)
      const end: AssistantStreamFrame = {
        type: 'end', attemptId, revision: 7, index: 5, outcome: { kind: 'abandoned' },
      }
      emit(pending)
      emit(end)
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream-batch', frames: [pending] },
      })
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream', frame: end },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('reduces a 1,000-chunk burst to 19 ordered follow frames', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    const attemptId = LlmAttemptId('assistant-batch-thousand')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()
    const frames: SessionFollowFrame[] = []

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      for (let index = 0; index < 1_000; index++) {
        ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, index + 2, index) })
      }
      const end: AssistantStreamFrame = {
        type: 'end', attemptId, revision: 1_002, index: 1_000, outcome: { kind: 'abandoned' },
      }
      ctx.emit('agent/assistant-stream', { agent, frame: end })
      for (let index = 0; index < 19; index++) {
        const next = await iterator.next()
        if (next.done !== false || next.value === undefined) throw new Error('follow ended before all frames arrived')
        frames.push(next.value)
      }
      expect(frames).toHaveLength(19)
      expect(frames.filter(frame => frame.type === 'assistant-stream-batch')).toHaveLength(16)
      expect(frames[0]).toMatchObject({ type: 'assistant-stream', frame: { type: 'start' } })
      expect(frames[1]).toMatchObject({ type: 'assistant-stream', frame: { type: 'chunk', index: 0 } })
      expect(frames.at(-1)).toEqual({ type: 'assistant-stream', frame: end })
      const chunks = frames.flatMap(frame => frame.type === 'assistant-stream' ? [frame.frame] : frame.type === 'assistant-stream-batch' ? frame.frames : [])
      expect(chunks.filter(frame => frame.type === 'chunk')).toHaveLength(1_000)
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('routes a continuation through Web aggregation with the batch policy it was given', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    session.append('turn/start', { turn: 1 })
    appendUserText(session, 'prompt')
    const held = appendAssistantText(session, 'reply', 1).seq
    // The deployment's own knob reaches the continuation follow through the
    // production SessionController, so a `1` here must keep every chunk single
    // rather than leaving the follow on the module default of 64.
    const controller = await createSessionTestController(ctx, {
      defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
      cwd: '/tmp',
      assistantStreamBatchSize: 1,
    })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const attemptId = LlmAttemptId('web-continuation-batch-one')
    const abort = new AbortController()
    const iterator = controller.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
      afterSeq: held,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { type: 'snapshot', continued: true },
      })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      await iterator.next()
      for (const frame of [0, 1, 2].map(index => assistantTextChunk(attemptId, index + 2, index))) {
        ctx.emit('agent/assistant-stream', { agent, frame })
        await expect(iterator.next()).resolves.toEqual({
          done: false,
          value: { type: 'assistant-stream', frame },
        })
      }
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('keeps every chunk single when assistantStreamBatchSize is one', async () => {    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 1,
    })
    const attemptId = LlmAttemptId('assistant-single-frame-attempt')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      await iterator.next()
      for (const frame of [0, 1, 2].map(index => assistantTextChunk(attemptId, index + 2, index))) {
        ctx.emit('agent/assistant-stream', { agent, frame })
        await expect(iterator.next()).resolves.toEqual({
          done: false,
          value: { type: 'assistant-stream', frame },
        })
      }
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('flushes a partial batch before a new attempt start and keeps its first chunk immediate', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
    })
    const firstAttempt = LlmAttemptId('assistant-batch-first-attempt')
    const secondAttempt = LlmAttemptId('assistant-batch-second-attempt')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()
    const emit = (frame: AssistantStreamFrame): void => {
      ctx.emit('agent/assistant-stream', { agent, frame })
    }

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      emit({ type: 'start', attemptId: firstAttempt, revision: 1, turn: 1, step: 1 })
      await iterator.next()
      emit(assistantTextChunk(firstAttempt, 2, 0))
      await iterator.next()
      const pending = assistantTextChunk(firstAttempt, 3, 1)
      const secondStart: AssistantStreamFrame = {
        type: 'start', attemptId: secondAttempt, revision: 4, turn: 2, step: 1,
      }
      emit(pending)
      emit(secondStart)
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream-batch', frames: [pending] },
      })
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: 'assistant-stream', frame: { ...secondStart, startedAfterSeq: -1 } },
      })
      const secondFirst = assistantTextChunk(secondAttempt, 5, 0)
      emit(secondFirst)
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream', frame: secondFirst },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('flushes a partial batch before a durable event', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
    })
    const attemptId = LlmAttemptId('assistant-batch-durable-attempt')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      await iterator.next()
      ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, 2, 0) })
      await iterator.next()
      const pending = assistantTextChunk(attemptId, 3, 1)
      ctx.emit('agent/assistant-stream', { agent, frame: pending })
      const durable = session.append('turn/start', { turn: 1 })
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream-batch', frames: [pending] },
      })
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'event', event: durable },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('flushes a partial batch before a session/created notification', async () => {
    const { ctx } = await harness()
    const sessionId = SessionId('assistant-batch-created')
    const session = ctx.sessions.create(sessionId, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
    })
    const attemptId = LlmAttemptId('assistant-batch-created-attempt')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      await iterator.next()
      ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, 2, 0) })
      await iterator.next()
      const pending = assistantTextChunk(attemptId, 3, 1)
      ctx.emit('agent/assistant-stream', { agent, frame: pending })
      ctx.emit('session/created', session)
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream-batch', frames: [pending] },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('filters the opening ordinal cut inside a buffered batch', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
    })
    const originalObserve = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return originalObserve(...args)
    })
    const attemptId = LlmAttemptId('assistant-batch-cut-attempt')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      const opening = iterator.next()
      await entered.promise
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, 2, 0) })
      ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, 3, 1) })
      release.resolve(undefined)
      await expect(opening).resolves.toMatchObject({
        done: false,
        value: { type: 'snapshot', assistantStream: { revision: 3 } },
      })

      const afterCut = [assistantTextChunk(attemptId, 4, 2), assistantTextChunk(attemptId, 5, 3)]
      for (const frame of afterCut) ctx.emit('agent/assistant-stream', { agent, frame })
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream-batch', frames: afterCut },
      })
    } finally {
      release.resolve(undefined)
      observe.mockRestore()
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('forwards revision one when the attached Agent lifecycle restarts after opening', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const attemptId = LlmAttemptId(`${session.id}:1`)
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'start', attemptId, revision: 1,
        turn: 1, step: 1,
      },
    })
    const oldChunk = { type: 'text-delta', index: 0, text: 'old' } as const
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'chunk', attemptId, revision: 2, index: 0,
        time: 101, chunk: oldChunk,
      },
    })
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          assistantStream: {
            revision: 2,
            activeAttempt: {
              attemptId,
              startedAfterSeq: -1,
              turn: 1,
              step: 1,
              nextIndex: 1,
              stream: [{ type: 'text-chunks', time0: 101, index: 0, dt: [], texts: ['old'] }],
            },
          },
        },
      })

      ctx.emit('agent/disposed', { agent })
      const replacementAgent = { id: session.id, session, status: 'running', ctx } as Agent
      const replacement: AssistantStreamFrame = {
        type: 'start', attemptId, revision: 1,
        turn: 2, step: 1,
      }
      ctx.emit('agent/assistant-stream', { agent: replacementAgent, frame: replacement })
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: 'assistant-stream', frame: { ...replacement, startedAfterSeq: -1 } },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('publishes an empty replacement baseline after an Agent frame revision gap', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const attemptId = LlmAttemptId('revision-gap-attempt')
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'start', attemptId, revision: 1,
        turn: 1, step: 1,
      },
    })
    const chunk = { type: 'text-delta', index: 0, text: 'after gap' } as const
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'chunk', attemptId, revision: 3, index: 0,
        time: 101, chunk,
      },
    })
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          assistantStream: { revision: 3 },
        },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('drops active attempts when an Agent chunk index is not dense', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const attemptId = LlmAttemptId('dense-index-attempt')
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'start', attemptId, revision: 1,
        turn: 1, step: 1,
      },
    })
    const chunk = { type: 'text-delta', index: 0, text: 'out of order' } as const
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'chunk', attemptId, revision: 2, index: 1,
        time: 101, chunk,
      },
    })
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          assistantStream: { revision: 2 },
        },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('reuses an unchanged Assistant baseline across follow openings', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const attemptId = LlmAttemptId('cached-baseline-attempt')
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'start', attemptId, revision: 1,
        turn: 1, step: 1,
      },
    })

    const firstAbort = new AbortController()
    const firstIterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, firstAbort.signal)[Symbol.asyncIterator]()
    const secondAbort = new AbortController()
    const secondIterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, secondAbort.signal)[Symbol.asyncIterator]()
    try {
      const first = await firstIterator.next()
      if (first.done || first.value.type !== 'snapshot') throw new Error('first follow did not open')
      const baseline = first.value.assistantStream
      expect(baseline).toMatchObject({ revision: 1, activeAttempt: { attemptId } })
      const second = await secondIterator.next()
      if (second.done || second.value.type !== 'snapshot') throw new Error('second follow did not open')
      expect(second.value.assistantStream).toEqual(baseline)
    } finally {
      firstAbort.abort()
      secondAbort.abort()
      await firstIterator.return?.()
      await secondIterator.return?.()
      await ctx.fiber.dispose()
    }
  })

  it('opens an empty Assistant baseline before the target Agent emits frames', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const { web } = await controllers(ctx)
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          assistantStream: { revision: 0 },
        },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('filters Assistant frames from another Session out of the target follow', async () => {
    const { ctx } = await harness()
    const target = ctx.sessions.create(undefined, { meta: { cwd: '/target' } })
    const other = ctx.sessions.create(undefined, { meta: { cwd: '/other' } })
    const otherAgent = { id: other.id, session: other, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: target.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { type: 'snapshot' },
      })

      ctx.emit('agent/assistant-stream', {
        agent: otherAgent,
        frame: {
          type: 'start', attemptId: LlmAttemptId('other-session-attempt'),
          revision: 1, turn: 1, step: 1,
        },
      })
      const targetEvent = target.append('turn/start', { turn: 1 })
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: 'event', event: targetEvent },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('does not replay a buffered Assistant frame already represented by the opening baseline', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const observationStarted = Promise.withResolvers<undefined>()
    const releaseObservation = Promise.withResolvers<undefined>()
    const originalObserve = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async (sessionId, options) => {
      observationStarted.resolve(undefined)
      await releaseObservation.promise
      return await originalObserve(sessionId, options)
    })
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      const opening = iterator.next()
      await observationStarted.promise
      const frame: AssistantStreamFrame = {
        type: 'start', attemptId: LlmAttemptId('opening-cut-attempt'),
        revision: 1, turn: 1, step: 1,
      }
      ctx.emit('agent/assistant-stream', { agent, frame })
      releaseObservation.resolve(undefined)
      await expect(opening).resolves.toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          assistantStream: { revision: 1, activeAttempt: { attemptId: frame.attemptId } },
        },
      })

      const durable = session.append('turn/start', { turn: 1 })
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: 'event', event: durable },
      })
    } finally {
      releaseObservation.resolve(undefined)
      observe.mockRestore()
      abort.abort()
      await iterator.return?.()
      await ctx.fiber.dispose()
    }
  })

  it('does not release an old-lifecycle frame after the opening baseline resets to revision one', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const attemptId = LlmAttemptId(`${session.id}:1`)
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'start', attemptId, revision: 1,
        turn: 1, step: 1,
      },
    })
    const observationStarted = Promise.withResolvers<undefined>()
    const releaseObservation = Promise.withResolvers<undefined>()
    const originalObserve = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async (sessionId, options) => {
      observationStarted.resolve(undefined)
      await releaseObservation.promise
      return await originalObserve(sessionId, options)
    })
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      const opening = iterator.next()
      await observationStarted.promise
      const oldChunk = { type: 'text-delta', index: 0, text: 'old lifecycle' } as const
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: {
          type: 'chunk', attemptId, revision: 2, index: 0,
          time: 101, chunk: oldChunk,
        },
      })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: {
          type: 'start', attemptId, revision: 1,
          turn: 2, step: 1,
        },
      })
      releaseObservation.resolve(undefined)
      await expect(opening).resolves.toMatchObject({
        done: false,
        value: {
          type: 'snapshot',
          assistantStream: {
            revision: 1,
            activeAttempt: {
              attemptId, startedAfterSeq: -1,
              turn: 2, step: 1, nextIndex: 0, stream: [],
            },
          },
        },
      })

      const durable = session.append('turn/start', { turn: 2 })
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: 'event', event: durable },
      })
    } finally {
      releaseObservation.resolve(undefined)
      observe.mockRestore()
      abort.abort()
      await iterator.return?.()
      await ctx.fiber.dispose()
    }
  })

  it('keeps assistant frames out of a durable-only follower', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const { web } = await controllers(ctx)
    const abort = new AbortController()
    const iterator = web.follow({
      address: { kind: 'session', sessionId: session.id },
    }, abort.signal)[Symbol.asyncIterator]()
    const opening = await iterator.next()
    expect(opening.value).not.toHaveProperty('assistantStream')
    const attemptId = LlmAttemptId('durable-only-attempt')

    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'start', attemptId, revision: 1,
        turn: 1, step: 1,
      },
    })
    const durable = session.append('turn/start', { turn: 1 })
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'end', attemptId, revision: 2, index: 0, outcome: { kind: 'abandoned' },
      },
    })
    const next = session.append('turn/end', {
      turn: 1, reason: { kind: 'completed' },
    })

    await expect(iterator.next()).resolves.toEqual({
      done: false, value: { type: 'event', event: durable },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: false, value: { type: 'event', event: next },
    })
    abort.abort()
    await iterator.next()
    await ctx.fiber.dispose()
  })


  it('follows raw tool events and preserves result metadata without a Tools service', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const { web } = await controllers(ctx)
    const abort = new AbortController()
    const stream = await openFollow(web, session.id, abort.signal)
    const collected = collect(stream, 2, abort)
    const call = session.append('tool/call', {
      turn: 1, step: 1, callId: ToolCallId('raw-call'), name: 'custom', arguments: '{malformed',
    })
    const result = session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('raw-call'),
        content: [{ type: 'text', text: 'raw output' }],
        isError: false,
      }),
      meta: { nested: { count: 2 }, paths: ['a.ts', 'b.ts'] },
    }, { surfaceOp: 'append' })

    const frames = await collected
    expect(frames).toEqual([
      { type: 'event', event: call },
      { type: 'event', event: result },
    ])
    expect((frames[1] as Extract<SessionFollowFrame, { type: 'event' }>).event.data)
      .toMatchObject({ meta: { nested: { count: 2 }, paths: ['a.ts', 'b.ts'] } })
  })

  it('follows live results without rescanning Session history', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const { web } = await controllers(ctx)
    const abort = new AbortController()
    const stream = await openFollow(web, session.id, abort.signal)
    const iterator = stream[Symbol.asyncIterator]()

    session.append('tool/call', {
      turn: 1, step: 1, callId: ToolCallId('live-fast'), name: 'term', arguments: '{"cmd":"pwd"}',
    })
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: 'event', event: { type: 'tool/call', data: { callId: 'live-fast' } } },
    })

    const events = vi.spyOn(session, 'snapshotEvents').mockImplementation(() => {
      throw new Error('live result rescanned Session history')
    })
    try {
      session.append('tool/result', {
        turn: 1, step: 1,
        message: createToolResultMessage({
          callId: ToolCallId('live-fast'),
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      await expect(iterator.next()).resolves.toMatchObject({
        value: { type: 'event', event: { type: 'tool/result', data: { message: { source: { callId: 'live-fast' } } } } },
      })
    } finally {
      events.mockRestore()
      abort.abort()
      await iterator.next()
      await ctx.fiber.dispose()
    }
  })

  it('serves raw call and result entries without parsing tool arguments', async () => {
    const { ctx } = await harness()
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const start = session.append('turn/start', { turn: 1 })
    const call = session.append('tool/call', {
      turn: 1, step: 1, callId: ToolCallId('history-call'), name: 'custom', arguments: '{broken',
    })
    const result = session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('history-call'),
        content: [{ type: 'text', text: 'failed raw output' }],
        isError: true,
      }),
      meta: { persisted: true, count: 3 },
    }, { surfaceOp: 'append' })

    const response = await remote.page({
      address: { kind: 'session', sessionId: session.id },
      throughSeq: session.seq - 1,
    })
    expect(response.ok).toBe(true)
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.records).toEqual([
      { type: 'event', event: start },
      { type: 'event', event: call },
      { type: 'event', event: result },
    ])
  })

  it.each([
    { name: 'two long Turns', replies: [9, 39, 39], beforeMessage: undefined, firstTurn: 2, steering: false },
    { name: 'the partial upper Turn and its predecessor', replies: [9, 39, 99], beforeMessage: 20, firstTurn: 2, steering: false },
    { name: 'an upper window beginning at its user message', replies: [9, 59, 59], beforeMessage: 0, firstTurn: 2, steering: false },
    { name: 'short Turns until 50 messages', replies: [9, 9, 9, 9, 9, 9], beforeMessage: undefined, firstTurn: 2, steering: false },
    { name: 'navigation until 200 messages', replies: [9, 49, 49, 49, 49], beforeMessage: undefined, firstTurn: 2, steering: false, minMessages: 200 },
    { name: 'steering within one Turn', replies: [9, 39, 39], beforeMessage: undefined, firstTurn: 2, steering: true },
    { name: 'exhausted history below both minima', replies: [9], beforeMessage: undefined, firstTurn: 1, steering: false },
    { name: 'the 500-message cap inside one Turn', replies: [9, 600], beforeMessage: undefined, firstTurn: undefined, steering: false },
  ])('paginates $name in one contiguous Turn window', async ({ replies, beforeMessage, firstTurn, steering, minMessages = 50 }) => {
    const { ctx } = await harness()
    onTestFinished(() => ctx.fiber.dispose())
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const starts: SessionEvent[] = []
    const messages: SessionEvent[][] = []
    for (const [index, count] of replies.entries()) {
      const turn = index + 1
      starts.push(session.append('turn/start', { turn }))
      const rows = [appendUserText(session, `prompt ${turn}`)]
      for (let step = 1; step <= count; step++) {
        rows.push(appendAssistantText(session, `reply ${turn}/${step}`, step, turn))
        if (steering && index === replies.length - 1 && step % 3 === 0) {
          rows.push(appendUserText(session, `steering ${step}`))
        }
      }
      messages.push(rows)
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const beforeSeq = beforeMessage === undefined ? session.seq : messages.at(-1)![beforeMessage]!.seq
    const response = await remote.page({
      address: { kind: 'session', sessionId: session.id },
      throughSeq: session.seq - 1,
      beforeSeq,
      maxMessages: 500,
      turnWindow: { minMessages, minTurns: 2 },
    })
    if (!response.ok) throw new Error('expected a history page')
    const page = pageEvents(response.value)
    const expectedStart = firstTurn === undefined ? messages.at(-1)!.at(-500)!.seq : starts[firstTurn - 1]!.seq
    expect(page.map(event => event.seq)).toEqual(Array.from({ length: beforeSeq - expectedStart }, (_, index) => expectedStart + index))
    expect(response.value.hasMore).toBe(expectedStart > 0)
    if (firstTurn === undefined) {
      expect(page.filter(event => event.type === 'user/message' || event.type === 'assistant/message')).toHaveLength(500)
      expect(page.some(event => event.type === 'user/message')).toBe(false)
    } else {
      expect(page[0]?.type).toBe('turn/start')
      expect(page.some(event => event.seq === messages[firstTurn - 1]![0]!.seq)).toBe(true)
    }
    if (beforeMessage === undefined) {
      const abort = new AbortController()
      const stream = remote.follow({
        address: { kind: 'session', sessionId: session.id },
        maxMessages: 500,
        turnWindow: { minMessages, minTurns: 2 },
      }, abort.signal)[Symbol.asyncIterator]()
      try {
        await expect(stream.next()).resolves.toMatchObject({
          done: false,
          value: { type: 'snapshot', records: response.value.records, hasMore: response.value.hasMore },
        })
      } finally {
        abort.abort()
        await stream.return?.()
      }
    }
  })

  it('counts only append-origin messages toward maxMessages and keeps each compaction summary with its replacement', async () => {
    const { ctx } = await harness()
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    session.append('turn/start', { turn: 1 })
    const first = appendUserText(session, 'first prompt')
    appendAssistantText(session, 'first reply', 1)
    const third = appendUserText(session, 'second prompt')
    appendAssistantText(session, 'second reply', 2)
    const shadowed = [...session.surface.nodes]
    const shadowedStart = shadowed[0]
    const shadowedEnd = shadowed.at(-1)
    if (shadowedStart === undefined || shadowedEnd === undefined) {
      throw new Error('expected a non-empty surface')
    }
    // A compaction transaction: a log-only summary record immediately followed by the
    // replacement that shadows the range.
    const summary = appendExtension(session, 'compaction/summary', {
      summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: shadowed[0], end: shadowed.at(-1) },
      shadowedSeqs: shadowed,
      shadowedTokenCount: 0,
      provider: 'p',
      model: 'm',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<context_checkpoint>summary</context_checkpoint>' }],
      source: checkpointSource('journal-compaction'),
    }), {
      surfaceOp: { op: 'replace', startSeq: shadowedStart, endSeq: shadowedEnd },
      sourceEventSeqs: [...shadowed, summary.seq],
    })

    const response = await remote.page({
      address: { kind: 'session', sessionId: session.id },
      throughSeq: session.seq - 1,
      maxMessages: 2,
    })
    if (!response.ok) throw new Error('unreachable')
    const page = pageEvents(response.value)
    // Two append-origin messages fill the page even though a replacement copy of
    // the same event type sits in the window: the copy is model-only.
    const messages = page.filter(event => event.type === 'user/message' || event.type === 'assistant/message')
    expect(messages.map(event => event.seq)).toEqual([third.seq, third.seq + 1, third.seq + 3])
    expect(page.some(event => event.seq === first.seq)).toBe(false)
    expect(response.value.hasMore).toBe(true)
    // The range stays contiguous, so the checkpoint's summary record is readable on
    // the same page as the checkpoint itself.
    const summaryIndex = page.findIndex(event => event.seq === summary.seq)
    expect(summaryIndex).toBeGreaterThan(-1)
    expect(page[summaryIndex + 1]?.seq).toBe(summary.seq + 1)
    expect(page.map(event => event.seq)).toEqual(page.map((_event, index) => third.seq + index))
  })

  it('paginates a message with a large embedded stream without expanding physical records', async () => {
    const { ctx } = await harness()
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const texts = Array.from({ length: 128 }, () => 'x')
    const message = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'x'.repeat(texts.length) }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      }),
      stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: texts.slice(1).map(() => 0), texts }],
    }, { surfaceOp: 'append' })

    const scalarMin = Math.min
    const min = vi.spyOn(Math, 'min').mockImplementation((...values) => {
      if (values.length > 2) throw new RangeError('variadic minimum rejected by regression harness')
      return scalarMin(...values)
    })
    try {
      const response = await remote.page({
        address: { kind: 'session', sessionId: session.id },
        throughSeq: message.seq,
        maxMessages: 1,
      })
      if (!response.ok) throw new Error('unreachable')
      expect(pageEvents(response.value).map(event => event.seq)).toEqual([message.seq])
      expect(response.value.records).toEqual([{ type: 'event', event: message }])
      expect(response.value.hasMore).toBe(true)
    } finally {
      min.mockRestore()
    }
  })

  it('keeps an earlier declared source on the same message-aligned page', async () => {
    const { ctx } = await harness()
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const source = session.append('request/context', { provider: 'p', model: 'm' })
    const laterSource = session.append('request/context', { provider: 'p', model: 'm' })
    const message = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'with source' }], source: { kind: 'user' },
    }), { sourceEventSeqs: [source.seq, laterSource.seq], surfaceOp: 'append' })

    const response = await remote.page({
      address: { kind: 'session', sessionId: session.id },
      throughSeq: message.seq,
      maxMessages: 1,
    })
    if (!response.ok) throw new Error('unreachable')
    expect(pageEvents(response.value).map(event => event.seq)).toEqual([source.seq, laterSource.seq, message.seq])
    expect(response.value.hasMore).toBe(false)
    await ctx.fiber.dispose()
  })

  it('keeps compact reasoning and tool-call runs nested in one attempt event', async () => {
    const { ctx } = await harness()
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const callId = ToolCallId('packed-call')
    const attempt = session.append('assistant/attempt', {
      turn: 1,
      step: 1,
      stream: [
        { type: 'reasoning-chunks', time0: 1, index: 0, dt: [1, 1], texts: ['r0', 'r1', 'r2'] },
        { type: 'tool-call-chunks', time0: 4, index: 1, id: callId, dt: [1, 1], args: ['a0', 'a1', 'a2'] },
      ],
    })

    const response = await remote.page({
      address: { kind: 'session', sessionId: session.id },
      throughSeq: session.seq - 1,
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.records).toEqual([{ type: 'event', event: attempt }])
    await ctx.fiber.dispose()
  })

  it('follows a result after turn/end without reading the addressed Session log', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const { web } = await controllers(ctx)
    const abort = new AbortController()
    const stream = await openFollow(web, session.id, abort.signal)
    const iterator = stream[Symbol.asyncIterator]()

    session.append('turn/start', { turn: 1 })
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: 'event', event: { type: 'turn/start' } },
    })
    session.append('tool/call', { turn: 1, step: 1, callId: ToolCallId('c-late'), name: 'term', arguments: '{"cmd":"tail"}' })
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: 'event', event: { type: 'tool/call' } },
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: 'event', event: { type: 'turn/end' } },
    })
    const events = vi.spyOn(session, 'snapshotEvents').mockImplementation(() => {
      throw new Error('live result rescanned Session history')
    })
    try {
      const result = session.append('tool/result', {
        turn: 1, step: 1,
        message: createToolResultMessage({
          callId: ToolCallId('c-late'),
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: 'event', event: result },
      })
    } finally {
      events.mockRestore()
      abort.abort()
      await iterator.next()
      await ctx.fiber.dispose()
    }
  })

  it('opens a continuation carrying only the events after the reported cursor', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    session.append('turn/start', { turn: 1 })
    appendUserText(session, 'prompt')
    const reply = appendAssistantText(session, 'reply', 1)
    const held = reply.seq
    const later = session.append('turn/start', { turn: 2 })

    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      afterSeq: held,
    }, abort.signal)[Symbol.asyncIterator]()
    const opening = await iterator.next()
    const snapshot = opening.value as Extract<SessionFollowFrame, { type: 'snapshot' }>
    try {
      expect(snapshot.continued).toBe(true)
      expect(snapshot.cursor).toBe(later.seq)
      // Only the gap crosses the wire: the client already holds everything up to
      // and including the cursor it reported.
      expect(snapshot.records.map(record => record.event.seq)).toEqual([later.seq])
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('answers an unusable continuation cursor with a complete window instead of failing', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    session.append('turn/start', { turn: 1 })
    appendUserText(session, 'prompt')
    appendAssistantText(session, 'reply', 1)

    const abort = new AbortController()
    // A cursor past the tail means the caller holds state this log does not
    // have; it must degrade to the ordinary opening rather than leaving the
    // caller without a window.
    for (const afterSeq of [session.seq + 5, session.seq + 1000]) {
      const iterator = history.follow({
        address: { kind: 'session', sessionId: session.id },
        afterSeq,
      }, abort.signal)[Symbol.asyncIterator]()
      const opening = await iterator.next()
      const snapshot = opening.value as Extract<SessionFollowFrame, { type: 'snapshot' }>
      expect(snapshot.continued).toBeUndefined()
      expect(snapshot.records.length).toBeGreaterThan(1)
      await iterator.return?.()
    }
    abort.abort()
    await ctx.fiber.dispose()
  })

  it('continues a cursor sitting exactly at the tail with an empty gap', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    session.append('turn/start', { turn: 1 })
    appendUserText(session, 'prompt')
    // Nothing was appended while the page was suspended: this is the common
    // phone-resume case, and re-sending the held window would be waste.
    const tail = session.seq - 1
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      afterSeq: tail,
    }, abort.signal)[Symbol.asyncIterator]()
    const opening = await iterator.next()
    const snapshot = opening.value as Extract<SessionFollowFrame, { type: 'snapshot' }>
    try {
      expect(snapshot.continued).toBe(true)
      expect(snapshot.cursor).toBe(tail)
      expect(snapshot.records).toEqual([])
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('rejects a malformed continuation cursor', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    const abort = new AbortController()
    // -1 is the empty-log cursor and stays legal; anything below it is a caller
    // defect rather than a curve to degrade over.
    for (const afterSeq of [-2, 1.5, Number.NaN]) {
      const iterator = history.follow({
        address: { kind: 'session', sessionId: session.id },
        afterSeq,
      }, abort.signal)[Symbol.asyncIterator]()
      await expect(iterator.next()).rejects.toThrow('afterSeq must be an integer >= -1')
    }
    abort.abort()
    await ctx.fiber.dispose()
  })

  it('rejects a malformed Assistant cursor instead of answering it as a mismatch', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    const abort = new AbortController()
    const valid: SessionAssistantCursor = {
      attemptId: LlmAttemptId('cursor-attempt'),
      startedAfterSeq: SessionSeq(0),
      revision: 1,
      nextIndex: 0,
    }
    // Every field is checked at the wire boundary, so each case drives the
    // request as a browser could send it rather than through the type.
    const cases: readonly [string, (request: Record<string, unknown>) => Record<string, unknown>][] = [
      ['assistantCursor.attemptId must be a non-empty string',
        request => ({ ...request, attemptId: '' })],
      ['assistantCursor.startedAfterSeq must be an integer >= -1',
        request => ({ ...request, startedAfterSeq: -2 })],
      ['assistantCursor.revision must be a non-negative integer',
        request => ({ ...request, revision: -1 })],
      ['assistantCursor.nextIndex must be a non-negative integer',
        request => ({ ...request, nextIndex: 1.5 })],
    ]
    try {
      for (const [message, mutate] of cases) {
        // The request is built as JSON, which is what a browser would send:
        // the wire validator, not the type, is what this case exercises.
        const request = JSON.parse(JSON.stringify({
          address: { kind: 'session', sessionId: session.id },
          assistantStream: true,
          assistantCursor: mutate({ ...valid }),
        })) as SessionFollowRequest
        const iterator = history.follow(request, abort.signal)[Symbol.asyncIterator]()
        await expect(iterator.next()).rejects.toThrow(message)
      }
      // A position without an opted-in stream names nothing the Host would send,
      // so answering it would silently look like a replacement.
      const iterator = history.follow({
        address: { kind: 'session', sessionId: session.id },
        assistantCursor: valid,
      }, abort.signal)[Symbol.asyncIterator]()
      await expect(iterator.next()).rejects.toThrow('assistantCursor requires assistantStream')
    } finally {
      abort.abort()
      await ctx.fiber.dispose()
    }
  })

  it('answers a reported Assistant position with metadata only while it still matches', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    const attemptId = LlmAttemptId('cursor-live-attempt')
    const emit = (frame: AssistantStreamFrame): void => {
      ctx.emit('agent/assistant-stream', { agent, frame })
    }
    emit({ type: 'start', attemptId, revision: 1, turn: 1, step: 1 })
    emit({
      type: 'chunk', attemptId, revision: 2, index: 0,
      time: 1, chunk: { type: 'text-delta', index: 0, text: 'a' },
    })
    // Open once to learn the durable cursor the attempt started after, then
    // close: the next opening is the reconnect this case is about.
    const first = new AbortController()
    const cursor = await (async () => {
      const iterator = history.follow({
        address: { kind: 'session', sessionId: session.id },
        assistantStream: true,
      }, first.signal)[Symbol.asyncIterator]()
      const opening = await iterator.next()
      first.abort()
      await iterator.next()
      return (opening.value as Extract<SessionFollowFrame, { type: 'snapshot' }>).cursor
    })()

    const position: SessionAssistantCursor = {
      attemptId, startedAfterSeq: -1, revision: 2, nextIndex: 1,
    }
    const abort = new AbortController()
    const matching = history.follow({
      address: { kind: 'session', sessionId: session.id },
      afterSeq: cursor,
      assistantStream: true,
      assistantCursor: position,
    }, abort.signal)[Symbol.asyncIterator]()
    try {
      await expect(matching.next()).resolves.toMatchObject({
        value: {
          type: 'snapshot',
          continued: true,
          assistantCursorApplied: 'resumed',
          assistantStream: { activeAttempt: { attemptId, nextIndex: 1, stream: [] } },
        },
      })
    } finally {
      abort.abort()
      await matching.next()
    }

    // The same position one index behind is not this stream's own prefix.
    const behind = new AbortController()
    const stale = history.follow({
      address: { kind: 'session', sessionId: session.id },
      afterSeq: cursor,
      assistantStream: true,
      assistantCursor: { ...position, nextIndex: 0 },
    }, behind.signal)[Symbol.asyncIterator]()
    try {
      await expect(stale.next()).resolves.toMatchObject({
        value: {
          type: 'snapshot',
          continued: true,
          assistantCursorApplied: 'replaced',
          assistantStream: {
            activeAttempt: {
              attemptId, nextIndex: 1, stream: [{ type: 'text-chunks', texts: ['a'] }],
            },
          },
        },
      })
    } finally {
      behind.abort()
      await stale.next()
      await ctx.fiber.dispose()
    }
  })

  it('fails the follow stream when the live buffer overflows', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    const abort = new AbortController()
    // Take the opening snapshot but never drain again: every append stays in
    // the follow buffer, so the bound trips and the stream fails loud.
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
    }, abort.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'snapshot' },
    })
    for (let index = 0; index < 10_100; index++) {
      session.append('turn/start', { turn: index })
    }
    // The generator rejects: the gateway turns the throw into a stream
    // error frame, and the client re-follows from a fresh snapshot.
    await expect(iterator.next()).rejects.toMatchObject({
      code: 'session/stream-overflow',
      message: 'session follow buffer exceeded',
    })
    await ctx.fiber.dispose()
  })

  it('counts individual, batched, and pending Assistant frames toward the live buffer overflow', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    const attemptId = LlmAttemptId('assistant-buffer-overflow')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      for (let index = 0; index < 10_000; index++) {
        ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, index + 2, index) })
      }
      await expect(iterator.next()).rejects.toMatchObject({
        code: 'session/stream-overflow',
        message: 'session follow buffer exceeded',
      })
    } finally {
      abort.abort()
      await iterator.return?.()
      await ctx.fiber.dispose()
    }
  })

  it('keeps a creation seed out of the follow buffer, so a large seed does not overflow', async () => {
    const { ctx } = await harness()
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
    const sessionId = SessionId('journal-created-overflow')
    // A prepared session refuses appends until the store announces it, so its
    // history arrives as the constructor seed. The creation replay starts at
    // `firstLiveSeq`, which is past that seed: the seed is served by the
    // opening snapshot and never queued, so its size cannot trip the bound.
    const seed: SessionEvent[] = []
    for (let turn = 0; turn < 10_100; turn++) {
      seed.push({ type: 'turn/start', seq: SessionSeq(turn), time: Date.now(), data: { turn } })
    }
    const prepared = ctx.sessions.prepare(sessionId, { seed, meta: { cwd: '/workspace' } })
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId },
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      const detach = ctx.sessions.enter(prepared)
      ctx.effect(() => detach, 'journal.created-overflow')
      ctx.sessions.announce(prepared)
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { type: 'snapshot' },
      })
      // The pump stays open on an empty buffer rather than reporting overflow;
      // a later live append is what it delivers next.
      prepared.append('turn/end', { turn: 10_099, reason: { kind: 'completed' } })
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { type: 'event' },
      })
    } finally {
      abort.abort()
      await ctx.fiber.dispose()
    }
  })

  it('delivers a partial batch on the deadline instead of waiting for the next chunk', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
      assistantStreamBatchDelayMs: 20,
    })
    const attemptId = LlmAttemptId('assistant-batch-deadline')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()

    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
      })
      await iterator.next()
      ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, 2, 0) })
      await iterator.next()

      // A producer that pauses after two of three batched chunks: nothing will
      // arrive to complete the batch, so the deadline alone must deliver it.
      const partial = [1, 2].map(index => assistantTextChunk(attemptId, index + 2, index))
      for (const frame of partial) ctx.emit('agent/assistant-stream', { agent, frame })
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: { type: 'assistant-stream-batch', frames: partial },
      })
    } finally {
      await disposeFollow(ctx, iterator, abort)
    }
  })

  it('clears the partial-batch deadline when the follow is torn down', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const { ctx } = await harness()
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    const agent = { id: session.id, session, status: 'running', ctx } as Agent
    const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() }, {
      assistantStreamBatchSize: 3,
      assistantStreamBatchDelayMs: 20,
    })
    const attemptId = LlmAttemptId('assistant-batch-deadline-dispose')
    const abort = new AbortController()
    const iterator = history.follow({
      address: { kind: 'session', sessionId: session.id },
      assistantStream: true,
    }, abort.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'start', attemptId, revision: 1, turn: 1, step: 1 },
    })
    await iterator.next()
    ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, 2, 0) })
    await iterator.next()
    ctx.emit('agent/assistant-stream', { agent, frame: assistantTextChunk(attemptId, 3, 1) })
    expect(vi.getTimerCount()).toBe(1)

    abort.abort()
    await iterator.return?.()
    // A deadline left armed would flush into a buffer whose follower is gone.
    expect(vi.getTimerCount()).toBe(0)
    await ctx.fiber.dispose()
  })
})
