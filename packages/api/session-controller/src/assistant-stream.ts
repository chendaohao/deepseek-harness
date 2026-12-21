/** Process-local assistant state retained for reconnecting Web followers. */

import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import type { SessionSeqCursor } from '@deepseek-ai/dsh-session'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  SessionAssistantCursor,
  SessionAssistantCursorOutcome,
  SessionAssistantStreamAttempt,
  SessionAssistantStreamBaseline,
} from './types.ts'

interface MutableAttempt {
  readonly attemptId: SessionAssistantStreamAttempt['attemptId']
  readonly startedAfterSeq: SessionSeqCursor
  readonly turn: number
  readonly step: number
  readonly stream: AssistantStreamAccumulator
  nextIndex: number
}

const EMPTY_BASELINE: SessionAssistantStreamBaseline = { revision: 0 }

/**
 * Folds dense Agent frames and materializes one shared immutable reconnect
 * baseline per accepted revision.
 */
export class SessionAssistantStreamAccumulator {
  private activeAttempt: MutableAttempt | undefined
  private revision = 0
  /** Cached baseline carrying the accumulated stream, rebuilt only when read after a change. */
  private withStream: SessionAssistantStreamBaseline = EMPTY_BASELINE
  /** Cached baseline without it, materialized independently of {@link withStream}. */
  private metadataOnly: SessionAssistantStreamBaseline = EMPTY_BASELINE
  private withStreamDirty = false
  private metadataDirty = false

  /**
   * Fold one trusted frame from the current attached Agent lifecycle.
   * @param frame - next dense process-local Assistant frame.
   * @param durableCursor - last committed Session seq when this frame was observed.
   */
  accept(frame: AssistantStreamFrame, durableCursor: SessionSeqCursor): void {
    if (frame.type === 'start' && frame.revision === 1 && this.revision !== 0) {
      this.activeAttempt = undefined
      this.revision = 0
    }
    if (frame.revision !== this.revision + 1) {
      this.activeAttempt = undefined
      this.revision = frame.revision
      this.invalidate()
      return
    }
    this.revision = frame.revision
    switch (frame.type) {
      case 'start':
        this.activeAttempt = {
          attemptId: frame.attemptId,
          startedAfterSeq: durableCursor,
          turn: frame.turn,
          step: frame.step,
          stream: new AssistantStreamAccumulator(),
          nextIndex: 0,
        }
        break
      case 'chunk': {
        const attempt = this.activeAttempt
        if (attempt === undefined
          || attempt.attemptId !== frame.attemptId
          || frame.index !== attempt.nextIndex) {
          this.activeAttempt = undefined
          break
        }
        attempt.stream.push({ time: frame.time, chunk: frame.chunk })
        attempt.nextIndex += 1
        break
      }
      case 'end':
        this.activeAttempt = undefined
        break
    }
    this.invalidate()
  }

  /**
   * Read the cached reconnect baseline, materializing it after a state change.
   * @returns the identity-stable baseline for the latest accepted revision.
   */
  snapshot(): SessionAssistantStreamBaseline {
    return this.fullSnapshot()
  }

  /**
   * Read the reconnect baseline without the accumulated stream.
   *
   * A caller that already holds the durable events this attempt preceded can
   * rebuild the transient prefix from its own log, so the compact copy of that
   * prefix only costs bytes on the wire and an expansion it cannot use. The
   * attempt's cursor metadata still lets it accept the frames that follow.
   * @returns the identity-stable metadata-only baseline for the latest accepted revision.
   */
  metadataSnapshot(): SessionAssistantStreamBaseline {
    return this.metadataSnapshotOfLatest()
  }

  /**
   * Decide which Assistant baseline one follow opening owes its caller.
   *
   * Two independent facts decide it. Whether the caller continues its durable
   * window (`continued`) says it already holds every durable event; whether it
   * names the attempt it is rendering and the dense index it expects next says
   * its rows describe this stream. Only both together mean those rows are still
   * current and the wire owes metadata alone. Otherwise the caller's rows
   * describe an attempt the Host no longer holds — one that ended while it was
   * away, or one a replaced Agent restarted — so it is owed the complete prefix
   * and rebuilds from it.
   * @param cursor - position the caller reported, absent when it reported none.
   * @param continued - whether the caller's durable cursor was continued.
   * @returns the baseline to send and how it answered a reported position; the
   *   outcome is undefined when the caller reported no position.
   */
  opening(cursor: SessionAssistantCursor | undefined, continued: boolean): {
    readonly baseline: SessionAssistantStreamBaseline
    readonly outcome: SessionAssistantCursorOutcome | undefined
  } {
    const attempt = this.activeAttempt
    // An attempt the Host no longer holds cannot be resumed: it ended, or a
    // replacement Agent retired it, so the durable settlement retires those
    // rows instead of a stream the Client would keep appending to.
    const resumed = continued
      && cursor !== undefined
      && attempt !== undefined
      && attempt.attemptId === cursor.attemptId
      && attempt.startedAfterSeq === cursor.startedAfterSeq
      && attempt.nextIndex === cursor.nextIndex
    let outcome: SessionAssistantCursorOutcome | undefined
    if (cursor !== undefined) outcome = resumed ? 'resumed' : 'replaced'
    return {
      baseline: resumed || (continued && cursor === undefined)
        ? this.metadataSnapshotOfLatest()
        : this.fullSnapshot(),
      outcome,
    }
  }

  /** Mark both cached baselines stale; each rebuilds only when something reads it. */
  private invalidate(): void {
    this.withStreamDirty = true
    this.metadataDirty = true
  }

  private metadataSnapshotOfLatest(): SessionAssistantStreamBaseline {
    if (!this.metadataDirty) return this.metadataOnly
    const activeAttempt = this.activeAttempt
    if (activeAttempt === undefined) {
      this.metadataOnly = { revision: this.revision }
    } else {
      this.metadataOnly = {
        revision: this.revision,
        activeAttempt: {
          attemptId: activeAttempt.attemptId,
          startedAfterSeq: activeAttempt.startedAfterSeq,
          turn: activeAttempt.turn,
          step: activeAttempt.step,
          nextIndex: activeAttempt.nextIndex,
          stream: [],
        },
      }
    }
    this.metadataDirty = false
    return this.metadataOnly
  }

  private fullSnapshot(): SessionAssistantStreamBaseline {
    if (!this.withStreamDirty) return this.withStream
    const metadata = this.metadataSnapshotOfLatest()
    const attempt = metadata.activeAttempt
    const activeAttempt = this.activeAttempt
    this.withStream = attempt === undefined || activeAttempt === undefined
      // Without a live attempt the two baselines carry the same fields, so one
      // object serves both rather than a copy nothing distinguishes.
      ? metadata
      : {
        revision: metadata.revision,
        activeAttempt: {
          ...attempt,
          stream: activeAttempt.stream.snapshot().map((record): JsonValue => {
            if (!isJsonValue(record)) throw new TypeError('Assistant stream record must be losslessly JSON-serializable')
            return record as JsonValue
          }),
        },
      }
    this.withStreamDirty = false
    return this.withStream
  }
}
