/** Disfluency removal: configured tiers, delimiter rules, and the preservation cases that motivate them. */
import { describe, expect, it } from 'vitest'
import { stripFillers, type FillerConfig } from '../src/filler.ts'

const config: FillerConfig = {
  enabled: true,
  interjections: ['嗯', '呃', '啊', '嗯嗯'],
  phrases: ['那个', '就是说', '然后呢'],
}

describe('stripFillers', () => {
  it('removes an interjection that opens the recording even when a word follows', () => {
    expect(stripFillers('嗯咱们这个 deployment 脚本嘛', config)).toBe('咱们这个 deployment 脚本嘛')
  })

  it('removes an interjection between delimiters', () => {
    expect(stripFillers('我先 build 一下，嗯，然后 push', config)).toBe('我先 build 一下，然后 push')
  })

  it('removes a phrase only when both sides are delimited', () => {
    expect(stripFillers('嗯对，就这么多', config)).toBe('对，就这么多')
    expect(stripFillers('那个，我们 team 的 KPI', config)).toBe('我们 team 的 KPI')
    expect(stripFillers('就是说，我先跑测试', config)).toBe('我先跑测试')
  })

  it('keeps a compound word that merely contains a configured phrase', () => {
    expect(stripFillers('那个人说的是真的', config)).toBe('那个人说的是真的')
    expect(stripFillers('这个项目要上线了', config)).toBe('这个项目要上线了')
  })

  it('prefers the longest configured entry at one position', () => {
    const longest: FillerConfig = { enabled: true, interjections: [], phrases: ['就是', '就是说呢'] }
    expect(stripFillers('就是说呢，先跑测试', longest)).toBe('先跑测试')
  })

  it('collapses the delimiters that removal leaves behind', () => {
    expect(stripFillers('嗯，这个，那个，还有呢', config)).toBe('这个，还有呢')
    expect(stripFillers('那个，嗯，对啊', config)).toBe('对啊')
  })

  it('returns the text unchanged while removal is disabled', () => {
    expect(stripFillers('嗯，那个，就这么多', { ...config, enabled: false })).toBe('嗯，那个，就这么多')
  })

  it('keeps English content and an empty transcript intact', () => {
    expect(stripFillers('Okay, Charles, it looks like a problem', config)).toBe('Okay, Charles, it looks like a problem')
    expect(stripFillers('', config)).toBe('')
  })
})

describe('stripFillers on provider transcripts', () => {
  const policy: FillerConfig = { enabled: true,
    interjections: ['嗯', '呃', '啊'],
    phrases: ['那个', '就是说', '就是说呢'] }

  it('cleans a mixed Chinese and English recording without touching its content words', () => {
    const verbatim = '嗯，咱们这个 deployment 脚本嘛，就是说我先 build 一下那个 image，然后 push 到 registry。嗯，对，就这么多。'
    expect(stripFillers(verbatim, policy))
      .toBe('咱们这个 deployment 脚本嘛，就是说我先 build 一下那个 image，然后 push 到 registry。对，就这么多。')
  })

  it('keeps a sentence that only opens with a content-bearing demonstrative', () => {
    expect(stripFillers('那个我们 team 的 KPI 其实吧，主要是看 Daily Active User', policy))
      .toBe('那个我们 team 的 KPI 其实吧，主要是看 Daily Active User')
    expect(stripFillers('又是说呢，我把这个部署到 Windows', { ...policy, phrases: ['就是说呢', '又是说呢'] }))
      .toBe('我把这个部署到 Windows')
  })

  it('removes a leading interjection before a demonstrative without eating the demonstrative', () => {
    expect(stripFillers('嗯那个人，就是说，走了', policy)).toBe('那个人，走了')
  })
})
