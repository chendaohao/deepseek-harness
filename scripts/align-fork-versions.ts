/**
 * Rewrite released manifests that carry a version other than the root's.
 *
 * Upstream's `release:dsh` bumps a fixed corpus: the manifests it ships. A fork that adds
 * its own packages leaves them on the previous line, and the drift repeats on every upstream
 * release, because the upstream commit cannot know about manifests it never contained.
 *
 * `verify-version-sync` and `check-workspace-constraints` both report that drift, but both run
 * in upstream's pull-request checks, which a fork merging upstream directly never reaches. This
 * file is the repair step: `scripts/merge-upstream.sh --finish` runs it before staging the merge.
 *
 * A manifest is rewritten only when its version differs from the root's, which is exactly the
 * set the check reports. Every manifest upstream bumps already carries the root version, so this
 * never rewrites one upstream owns and never conflicts with its side of a merge. Rewriting is
 * idempotent: a second run finds nothing left to align.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { readVersions, type VersionReport } from './verify-version-sync.ts'

/** One manifest to move onto the root version. */
export interface Alignment {
  /** Repository-relative path of the manifest. */
  readonly path: string
  /** The version it carries now, or `undefined` when it declares none. */
  readonly from: string | undefined
  /** The version it must carry, which is the root's. */
  readonly to: string
}

/**
 * Read a required repository file.
 * @param path - Absolute path.
 * @returns The file's text.
 */
function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot read ${path}: ${message}`)
  }
}

/**
 * Escape a version for a regular expression.
 * @param value - The literal text to match.
 * @returns The pattern fragment matching it literally.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Rewrite the top-level `version` value of a manifest in place, preserving its formatting and
 * key order, so the diff a merge carries is the one line that changed.
 * @param text - The manifest's text.
 * @param from - The version the manifest currently declares.
 * @param to - The version to write.
 * @param path - Repository-relative path, for the error message.
 * @returns The manifest's new text.
 */
export function rewriteVersion(text: string, from: string, to: string, path: string): string {
  const pattern = new RegExp(`("version"\\s*:\\s*)"${escapeRegExp(from)}"`)
  if (!pattern.test(text)) {
    throw new Error(`${path}: cannot locate the version ${from} to replace with ${to}`)
  }
  return text.replace(pattern, `$1"${to}"`)
}

/**
 * Choose the manifests to move onto the root version. A manifest declaring no version cannot be
 * aligned by rewriting it, and a release family requires one, so it fails here by name.
 * @param report - The root version and every released manifest's version.
 * @returns The manifests to rewrite, in path order.
 */
export function planAlignment(report: VersionReport): Alignment[] {
  const { rootVersion, manifests } = report
  if (rootVersion === undefined) throw new Error('the root package.json declares no version')
  const drifted = manifests
    .filter(manifest => manifest.version !== rootVersion)
    .sort((left, right) => left.path.localeCompare(right.path))
  const unversioned = drifted.filter(manifest => manifest.version === undefined)
  if (unversioned.length > 0) {
    const paths = unversioned.map(manifest => manifest.path).join(', ')
    throw new Error(`these manifests declare no version to align onto ${rootVersion}: ${paths}`)
  }
  return drifted.map(manifest => ({ path: manifest.path, from: manifest.version, to: rootVersion }))
}

/**
 * Align every drifted released manifest of a repository.
 * @param root - Repository root.
 * @param write - Whether to rewrite the manifests, or only report what would change.
 * @returns The lines describing the work, one per manifest.
 */
export function alignVersions(root: string, write: boolean): string[] {
  const planned = planAlignment(readVersions(root))
  for (const entry of planned) {
    if (!write) continue
    const path = join(root, entry.path)
    // `planAlignment` rejected a missing version, so `from` is a string here.
    writeFileSync(path, rewriteVersion(readText(path), entry.from ?? '', entry.to, entry.path))
  }
  return planned.map(entry => `${entry.path}: ${entry.from} -> ${entry.to}`)
}

const invokedPath = process.argv[1]
const isMain = invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href
if (isMain) {
  // `--check` reports the drift without rewriting; every other argument is the repository root.
  const args = process.argv.slice(2)
  const write = !args.includes('--check')
  const root = resolve(args.find(argument => argument !== '--check') ?? join(import.meta.dirname, '..'))
  try {
    const lines = alignVersions(root, write)
    if (lines.length === 0) {
      console.log('align-fork-versions: every released manifest already carries the root version')
    } else {
      for (const line of lines) console.log(`align-fork-versions: ${write ? 'aligned' : 'would align'} ${line}`)
      // A check that would rewrite something is a failure the caller must act on; a run that
      // rewrote it succeeded.
      if (!write) process.exitCode = 1
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`align-fork-versions: ${message}`)
    process.exitCode = 1
  }
}
