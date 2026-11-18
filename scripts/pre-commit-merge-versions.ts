/**
 * Reject a merge that would commit released manifests disagreeing with the root version.
 *
 * Upstream's `release:dsh` rewrites the manifests it ships. A fork package added under
 * `packages/` keeps the previous version line, so every upstream release leaves it behind, and
 * both gates that would report the drift — `verify-version-sync` and the workspace
 * `constraints` check — run in upstream's pull-request checks, which a fork merging upstream
 * directly never reaches.
 *
 * `scripts/merge-upstream.sh --finish` aligns the versions before staging, and that run is
 * unaffected by this file. A plain `git merge` never reaches that script, so this hook stops it
 * instead: a hook cannot repair the commit it guards. Git freezes the index before it runs
 * `pre-merge-commit` or `pre-commit`, so a version rewritten here never reaches the merge commit,
 * and the author would merge a drifted tree believing the hook had handled it. Rejecting keeps
 * the drift visible and names the one command that fixes it.
 *
 * Only a merge is inspected. Upstream's own commits are synchronized by its release bump, and a
 * same-branch edit cannot silently strand a released manifest behind a newer root version, so an
 * ordinary commit pays one `MERGE_HEAD` check.
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { planAlignment } from './align-fork-versions.ts'
import { readVersions } from './verify-version-sync.ts'

/**
 * Report whether the commit being created is a merge.
 *
 * `MERGE_HEAD` alone cannot answer this. A merge stopped for conflict resolution keeps it, and
 * that merge concludes through `pre-commit`, which every commit runs. A merge git resolves by
 * itself runs `pre-merge-commit` after removing `MERGE_HEAD`, so that hook runs only for a merge
 * and needs no further test.
 * @param root - Repository root.
 * @param hook - The hook git is running, which the caller knows from how git invoked it.
 * @returns Whether a merge is being concluded.
 */
export function mergeInProgress(root: string, hook: string): boolean {
  if (hook === 'pre-merge-commit') return true
  return existsSync(join(root, '.git', 'MERGE_HEAD'))
}

/**
 * List the manifests a merge left on a version other than the root's.
 * @param root - Repository root.
 * @returns One line per drifted manifest.
 */
export function mergeVersionDrift(root: string): string[] {
  return planAlignment(readVersions(root)).map(entry => `${entry.path}: ${entry.from ?? 'no version'} -> ${entry.to}`)
}

const invokedPath = process.argv[1]
const isMain = invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href
if (isMain) {
  // The hook name is the only argument; each lefthook job passes its own.
  const hook = process.argv[2] ?? ''
  const root = resolve(process.argv[3] ?? join(import.meta.dirname, '..'))
  try {
    if (!mergeInProgress(root, hook)) process.exit(0)
    const drift = mergeVersionDrift(root)
    if (drift.length > 0) {
      console.error(`${hook}: this merge would commit released manifests on a version other than the root version:`)
      for (const line of drift) console.error(`  ${line}`)
      console.error('Run `node scripts/align-fork-versions.ts`, stage the result, and repeat the merge commit.')
      process.exitCode = 1
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`${hook}: cannot read the released manifest versions: ${message}`)
    process.exitCode = 1
  }
}
