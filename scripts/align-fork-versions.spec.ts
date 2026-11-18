import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { alignVersions, planAlignment, rewriteVersion } from './align-fork-versions.ts'

/** Path of the command `merge-upstream.sh --finish` spawns. */
const script = join(import.meta.dirname, 'align-fork-versions.ts')

/**
 * Build a repository holding the given manifests, with their exact text preserved.
 * @param files - Manifest path to its full text.
 * @returns The temporary root.
 */
function repository(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-align-versions-'))
  // Reading the corpus needs both roots present; a test that wants one absent deletes it.
  for (const group of ['packages', 'apps']) mkdirSync(join(root, group), { recursive: true })
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, text)
  }
  return root
}

/**
 * Render a manifest the way the release tooling writes one.
 * @param version - The version field, or `undefined` for a manifest declaring none.
 * @param extra - Additional lines to place after the version, to prove they survive.
 * @returns The manifest text.
 */
function manifest(version: string | undefined, extra = ''): string {
  const fields = ['  "name": "@deepseek-ai/dsh-example"']
  if (version !== undefined) fields.push(`  "version": "${version}"`)
  fields.push('  "private": false')
  if (extra !== '') fields.push(extra.replace(/,$/, ''))
  return `{\n${fields.map(field => `${field},`).join('\n').replace(/,$/, '')}\n}\n`
}

describe('planning the alignment', () => {
  it('selects only the manifests carrying another version, in path order', () => {
    const report = {
      rootVersion: '1.2.3',
      manifests: [
        { path: 'packages/a/a/package.json', version: '1.2.3' },
        { path: 'packages/b/b/package.json', version: '1.2.2' },
        { path: 'apps/c/package.json', version: '1.2.1' },
      ],
    }
    expect(planAlignment(report)).toEqual([
      { path: 'apps/c/package.json', from: '1.2.1', to: '1.2.3' },
      { path: 'packages/b/b/package.json', from: '1.2.2', to: '1.2.3' },
    ])
  })

  it('selects nothing when every manifest already carries the root version', () => {
    const report = {
      rootVersion: '1.2.3',
      manifests: [{ path: 'packages/a/a/package.json', version: '1.2.3' }],
    }
    expect(planAlignment(report)).toEqual([])
  })

  it('fails when the root declares no version, since there is nothing to align onto', () => {
    expect(() => planAlignment({ rootVersion: undefined, manifests: [{ path: 'packages/a/a/package.json', version: '1.0.0' }] }))
      .toThrow(/root package.json declares no version/)
  })

  it('names a manifest with no version rather than leaving it in the drift', () => {
    const report = {
      rootVersion: '1.2.3',
      manifests: [
        { path: 'packages/a/a/package.json', version: undefined },
        { path: 'packages/b/b/package.json', version: '1.2.2' },
      ],
    }
    expect(() => planAlignment(report)).toThrow(/declare no version to align onto 1\.2\.3: packages\/a\/a\/package\.json/)
  })
})

describe('rewriting a manifest', () => {
  it('replaces only the version value, leaving key order and formatting intact', () => {
    const text = '{\n  "name": "@deepseek-ai/dsh-example",\n  "version": "0.2.2-rc.1",\n  "type": "module"\n}\n'
    expect(rewriteVersion(text, '0.2.2-rc.1', '0.2.2-rc.4', 'packages/a/a/package.json')).toBe(
      '{\n  "name": "@deepseek-ai/dsh-example",\n  "version": "0.2.2-rc.4",\n  "type": "module"\n}\n',
    )
  })

  it('treats the version as a literal, not a pattern', () => {
    const text = '{\n  "version": "1.0.0+build.1"\n}\n'
    expect(rewriteVersion(text, '1.0.0+build.1', '2.0.0', 'package.json')).toContain('"version": "2.0.0"')
  })

  it('ignores a dependency whose version-like text follows the field name', () => {
    const text = '{\n  "version": "1.0.0",\n  "dependencies": { "x": "1.0.0" }\n}\n'
    expect(rewriteVersion(text, '1.0.0', '2.0.0', 'package.json')).toBe(
      '{\n  "version": "2.0.0",\n  "dependencies": { "x": "1.0.0" }\n}\n',
    )
  })

  it('fails by name when the version it was told to replace is absent', () => {
    expect(() => rewriteVersion('{ "version": "3.0.0" }\n', '1.0.0', '2.0.0', 'packages/a/a/package.json'))
      .toThrow(/packages\/a\/a\/package\.json: cannot locate the version 1\.0\.0/)
  })
})

describe('aligning a repository', () => {
  it('rewrites the drifted manifests and leaves the synchronized ones byte-identical', () => {
    const aligned = manifest('0.2.2-rc.4', '  "license": "MIT",')
    const root = repository({
      'package.json': manifest('0.2.2-rc.4'),
      'packages/bundle/crew/package.json': manifest('0.2.2-rc.1', '  "license": "MIT",'),
      'packages/core/session/package.json': aligned,
    })
    try {
      expect(alignVersions(root, true)).toEqual(['packages/bundle/crew/package.json: 0.2.2-rc.1 -> 0.2.2-rc.4'])
      expect(readFileSync(join(root, 'packages/bundle/crew/package.json'), 'utf8')).toBe(aligned)
      expect(readFileSync(join(root, 'packages/core/session/package.json'), 'utf8')).toBe(aligned)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('is idempotent, so a second run reports nothing left to align', () => {
    const drifted = manifest('0.2.2-rc.1')
    const root = repository({
      'package.json': manifest('0.2.2-rc.4'),
      'packages/bundle/crew/package.json': drifted,
    })
    try {
      expect(alignVersions(root, true)).toHaveLength(1)
      expect(alignVersions(root, true)).toEqual([])
      expect(readFileSync(join(root, 'packages/bundle/crew/package.json'), 'utf8')).toBe(
        manifest('0.2.2-rc.4'),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports without writing when the caller only asks what would change', () => {
    const root = repository({
      'package.json': manifest('0.2.2-rc.4'),
      'packages/bundle/crew/package.json': manifest('0.2.2-rc.1'),
    })
    try {
      expect(alignVersions(root, false)).toEqual(['packages/bundle/crew/package.json: 0.2.2-rc.1 -> 0.2.2-rc.4'])
      expect(readFileSync(join(root, 'packages/bundle/crew/package.json'), 'utf8')).toBe(manifest('0.2.2-rc.1'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('align-fork-versions command', () => {
  it('exits 0 after aligning and 1 when a check still finds drift', () => {
    const root = repository({
      'package.json': manifest('0.2.2-rc.4'),
      'packages/bundle/crew/package.json': manifest('0.2.2-rc.1'),
    })
    try {
      const check = spawnSync(process.execPath, [script, root, '--check'], { encoding: 'utf8' })
      expect(check.status).toBe(1)
      expect(check.stdout).toContain('would align packages/bundle/crew/package.json: 0.2.2-rc.1 -> 0.2.2-rc.4')

      const aligned = spawnSync(process.execPath, [script, root], { encoding: 'utf8' })
      expect(aligned.status).toBe(0)
      expect(aligned.stdout).toContain('aligned packages/bundle/crew/package.json')

      const settled = spawnSync(process.execPath, [script, root, '--check'], { encoding: 'utf8' })
      expect(settled.status).toBe(0)
      expect(settled.stdout).toContain('already carries the root version')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reads --check as a flag rather than as the repository root', () => {
    // The default root is the repository the script lives in, which is aligned, so a run
    // that mistook the flag for a path would fail instead of reporting a clean tree.
    const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8', cwd: join(import.meta.dirname, '..') })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('every released manifest already carries the root version')
    expect(result.stderr).not.toContain('--check')
  })

  it('exits 1 with the reason when a manifest cannot be aligned', () => {
    const root = repository({
      'package.json': manifest('0.2.2-rc.4'),
      'packages/bundle/crew/package.json': manifest(undefined),
    })
    try {
      const result = spawnSync(process.execPath, [script, root], { encoding: 'utf8' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('align-fork-versions:')
      expect(result.stderr).toContain('declare no version')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('exits 1 when the tree has no released manifest to read', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-align-versions-empty-'))
    try {
      const result = spawnSync(process.execPath, [script, root], { encoding: 'utf8' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('align-fork-versions:')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
