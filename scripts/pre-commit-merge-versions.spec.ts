import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mergeInProgress, mergeVersionDrift } from './pre-commit-merge-versions.ts'

/** Path of the command both merge hooks run. */
const script = join(import.meta.dirname, 'pre-commit-merge-versions.ts')

/**
 * Render a manifest whose version is the only field under test.
 * @param version - The version to declare.
 * @returns The manifest text.
 */
function manifest(version: string): string {
  return `{\n  "name": "@deepseek-ai/dsh-example",\n  "version": "${version}"\n}\n`
}

/**
 * Build a repository with a real `.git` directory, so `MERGE_HEAD` can be placed as git would.
 * @param files - Manifest path to its text.
 * @returns The temporary root.
 */
function repository(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-merge-versions-'))
  for (const group of ['packages', 'apps']) mkdirSync(join(root, group), { recursive: true })
  mkdirSync(join(root, '.git'), { recursive: true })
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, text)
  }
  return root
}

/** The manifests every test starts from: a root version and one fork package behind it. */
const DRIFTED = {
  'package.json': manifest('0.2.2-rc.4'),
  'packages/bundle/crew/package.json': manifest('0.2.2-rc.1'),
}

/** A tree whose fork package already carries the root version. */
const ALIGNED = {
  'package.json': manifest('0.2.2-rc.4'),
  'packages/bundle/crew/package.json': manifest('0.2.2-rc.4'),
}

describe('detecting the merge', () => {
  it('treats pre-merge-commit as a merge, since git runs it only to conclude one', () => {
    const root = repository(DRIFTED)
    try {
      // No MERGE_HEAD: git removed it before running this hook.
      expect(mergeInProgress(root, 'pre-merge-commit')).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('recognizes a conflicted merge from MERGE_HEAD under pre-commit', () => {
    const root = repository(DRIFTED)
    try {
      writeFileSync(join(root, '.git', 'MERGE_HEAD'), `${'a'.repeat(40)}\n`)
      expect(mergeInProgress(root, 'pre-commit')).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('leaves an ordinary commit alone', () => {
    const root = repository(DRIFTED)
    try {
      expect(mergeInProgress(root, 'pre-commit')).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('reading the drift', () => {
  it('names each manifest the merge left on another version', () => {
    const root = repository(DRIFTED)
    try {
      expect(mergeVersionDrift(root)).toEqual(['packages/bundle/crew/package.json: 0.2.2-rc.1 -> 0.2.2-rc.4'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports nothing for a merge that left the tree synchronized', () => {
    const root = repository(ALIGNED)
    try {
      expect(mergeVersionDrift(root)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the hook command', () => {
  it('exits 0 without reading anything for a commit that is not a merge', () => {
    const root = repository(DRIFTED)
    try {
      const result = spawnSync(process.execPath, [script, 'pre-commit', root], { encoding: 'utf8' })
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a merge that would commit drifted manifests, naming each one', () => {
    const root = repository(DRIFTED)
    try {
      const result = spawnSync(process.execPath, [script, 'pre-merge-commit', root], { encoding: 'utf8' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('pre-merge-commit: this merge would commit released manifests')
      expect(result.stderr).toContain('packages/bundle/crew/package.json: 0.2.2-rc.1 -> 0.2.2-rc.4')
      expect(result.stderr).toContain('node scripts/align-fork-versions.ts')
      // The hook reports the drift; rewriting the tree is the aligner's job.
      expect(readFileSync(join(root, 'packages/bundle/crew/package.json'), 'utf8')).toBe(manifest('0.2.2-rc.1'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('accepts a merge whose manifests already carry the root version', () => {
    const root = repository(ALIGNED)
    try {
      const result = spawnSync(process.execPath, [script, 'pre-merge-commit', root], { encoding: 'utf8' })
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('exits 1 with the reason when a merge left a manifest it cannot read', () => {
    const root = repository({
      'package.json': manifest('0.2.2-rc.4'),
      'packages/bundle/crew/package.json': '{\n  "name": "@deepseek-ai/dsh-example"\n}\n',
    })
    try {
      const result = spawnSync(process.execPath, [script, 'pre-merge-commit', root], { encoding: 'utf8' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('declare no version')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
