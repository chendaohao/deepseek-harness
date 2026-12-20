/**
 * Disfluency removal for finished transcripts. Recognizers transcribe speech verbatim, including interjections and
 * discourse fillers; this module removes configured fillers without touching words that merely contain them.
 */

/**
 * Configured filler removal. Two tiers keep the risky removals out of the safe ones: an interjection carries no content
 * and may be followed directly by a word, while a phrase needs a delimiter on both sides so that `那个人` survives.
 */
export interface FillerConfig {
  /** Apply removal to finished transcripts. */
  enabled: boolean
  /** Pure interjections removed after a recording edge or delimiter, even when a word follows. */
  interjections: readonly string[]
  /** Discourse markers removed only when a recording edge or delimiter bounds both sides. */
  phrases: readonly string[]
}

/** Characters that delimit a standalone filler in Chinese and English transcripts. */
const DELIMITER = /[\s\p{P}\p{S}]/u

/** Recording edges count as delimiters, so a filler may open or close the text. */
function delimited(text: string, start: number, end: number): { left: boolean; right: boolean } {
  return {
    left: start === 0 || DELIMITER.test(text[start - 1] as string),
    right: end === text.length || DELIMITER.test(text[end] as string),
  }
}

/** Match the longest entries first so that `就是说呢` is not reached after `就是说`. */
function ordered(words: readonly string[]): readonly string[] {
  return [...new Set(words.filter(word => word.length > 0))].sort((a, b) => b.length - a.length)
}

/** One left-to-right pass over the longest matching filler at each position. */
function scan(text: string, words: readonly string[], accept: (text: string, start: number, end: number) => boolean): string {
  const candidates = ordered(words)
  if (candidates.length === 0) return text
  let output = '', index = 0
  while (index < text.length) {
    const char = text[index] as string
    const match = candidates.find(word => text.startsWith(word, index))
    if (match !== undefined) {
      const end = index + match.length
      if (accept(text, index, end)) { index = end; continue }
    }
    output += char
    index += 1
  }
  return output
}

/** Collapse the doubled delimiters and edge whitespace that removal leaves behind. */
function tidy(text: string): string {
  return text
    // Two adjacent punctuation marks select the stronger terminator; a separator before it is redundant.
    .replace(/[，、]\s*([。！？；：])/gu, '$1')
    .replace(/([。！？；：])\s*[，、]+/gu, '$1')
    .replace(/([，、])\s*[，、]+/gu, '$1')
    // Removal leaves a separator where a filler stood between a word and punctuation; drop the gap only.
    .replace(/\s+(?=[，。！？；：、])/gu, '')
    // A separator that opens the text, or follows another separator, no longer separates anything.
    .replace(/^[\s，、]+/u, '')
    .replace(/([，。！？；：、])\s*[，、]+/gu, '$1')
    // Chinese text takes no space after its own full-width punctuation.
    .replace(/([，。！？；：、])\s+/gu, '$1')
    .replace(/\s{2,}/gu, ' ')
    .trim()
}

/**
 * Remove configured disfluencies from one finished transcript.
 * @param text - verbatim transcript returned by the provider.
 * @param config - configured word tiers and the enable flag.
 * @returns text without the configured fillers, `text` unchanged while removal is disabled.
 */
export function stripFillers(text: string, config: FillerConfig): string {
  if (!config.enabled) return text
  // Interjections run first: a phrase may then find its delimiters where the recording opened with an interjection.
  const withoutInterjections = scan(text, config.interjections, (source, start, end) => delimited(source, start, end).left)
  const withoutPhrases = scan(withoutInterjections, config.phrases, (source, start, end) => {
    const { left, right } = delimited(source, start, end)
    return left && right
  })
  return tidy(withoutPhrases)
}
