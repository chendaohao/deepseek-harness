/** Runtime constructors and protocol constants for the goal domain. */

import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { GoalId as GoalIdType } from './types.ts'
import type { GoalErrorCode } from './domain.ts'

/** Version of the goal change embedded in a round-zero message source. */
export const GOAL_CHANGE_VERSION = 1

/**
 * Brand a string as a goal id.
 * @param id - raw goal identifier.
 * @returns the same string with the compile-time brand.
 */
export function GoalId(id: string): GoalIdType {
  return id as GoalIdType
}

/** Error returned by the goal domain boundary. */
export class GoalError extends HarnessError {
  /**
   * @param message - human-readable rejection reason.
   * @param code - stable machine-routable classification.
   */
  constructor(message: string, code: GoalErrorCode) {
    super(message, code)
    this.name = 'GoalError'
  }
}

/**
 * Completion refused by a `goal/pre-complete` policy listener. The attached
 * identity is the policy's own, so a caller can route on the refusal without
 * parsing prose; the class name exists to tell a policy veto apart from the
 * domain's own transition rejections.
 */
export class GoalCompletionRejected extends HarnessError {
  /**
   * @param message - the refusing listener's explanation.
   * @param info - policy-owned failure name and stable code.
   */
  constructor(message: string, info: { readonly name: string; readonly code: string }) {
    super(message, info.code)
    this.name = info.name
  }
}
