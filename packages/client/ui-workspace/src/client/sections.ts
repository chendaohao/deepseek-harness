/**
 * Plugin-facing extension point for extra Session sections rendered above the
 * Workspace groups. A section claims Session rows: a claimed row leaves its
 * Workspace group and renders in the section instead, so each row keeps one
 * visible location. Sections are registered by client plugins through
 * `ctx.workspaceSections` and re-read on every render.
 * @module @deepseek-ai/dsh-client-ui-workspace/sections
 */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionRowState } from './tree.ts'

/** Inputs a section selector reads to claim Session rows. */
export interface WorkspaceSectionInput {
  /** Current Session list snapshot. */
  readonly list: SessionListState
  /** Workspaces in Host group order with their caller-projected Session order. */
  readonly workspaces: readonly WorkspaceView[]
  /** Registry-global pin and archive sets plus the archived filter. */
  readonly rowState: SessionRowState
}

/** Icon a section header shows; `folder` is the default. */
export type WorkspaceSectionIcon = 'pin' | 'folder'

/** One extra Session section rendered above the Workspace groups. */
export interface WorkspaceSection {
  /** Stable id, unique among registered sections; the rendered group key is `section:<id>`. */
  readonly id: string
  /** Position among sections; lower first, ties by id. */
  readonly order?: number
  /** Section header label, read at render time so it follows locale changes. */
  readonly label: () => string
  /** Header glyph; `folder` when omitted. */
  readonly icon?: WorkspaceSectionIcon
  /** Non-blank Session rows shown before the section folds the rest behind its overflow row; the browser default when omitted. */
  readonly watermarkBase?: number
  /** Session ids this section shows, in display order. */
  readonly sessions: (input: WorkspaceSectionInput) => readonly SessionId[]
}

/**
 * Reactive registry of extra Session sections. Registering or removing a
 * section publishes a new snapshot; the browser re-derives its groups.
 */
export class WorkspaceSectionRegistry {
  private readonly source = createSnapshotStore<readonly WorkspaceSection[]>([])
  private readonly entries = new Map<string, WorkspaceSection>()
  /** Current sections ordered by `order` then id. */
  readonly sections: ObservableSnapshot<readonly WorkspaceSection[]> = this.source

  /**
   * Register one section for the browser's next render.
   * @param section - section definition.
   * @returns removal of this registration.
   * @throws when a section with the same id is already registered.
   */
  register(section: WorkspaceSection): () => void {
    if (this.entries.has(section.id)) throw new Error(`Duplicate workspace section: ${section.id}`)
    if (section.watermarkBase !== undefined && (!Number.isInteger(section.watermarkBase) || section.watermarkBase < 1)) {
      throw new Error(`workspace section ${section.id}: watermarkBase must be a positive integer`)
    }
    this.entries.set(section.id, section)
    this.publish()
    return () => {
      if (this.entries.get(section.id) !== section) return
      this.entries.delete(section.id)
      this.publish()
    }
  }

  private publish(): void {
    const ordered = [...this.entries.values()]
      .sort((left, right) => (left.order ?? 0) - (right.order ?? 0) || left.id.localeCompare(right.id))
    this.source.set(ordered)
  }
}

/** Group key of one section's rendered rows. */
export function sectionGroupKey(id: string): string {
  return `section:${id}`
}
