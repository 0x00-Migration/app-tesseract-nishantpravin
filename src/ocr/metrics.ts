/**
 * Computes Unicode-safe Levenshtein distance between two sequences.
 */
function levenshtein<T>(a: T[], b: T[]): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m

  let prev = new Array<number>(n + 1)
  let curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j

  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]
}

export function normalizeOcrText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim()
}

/**
 * Character Error Rate (CER) over normalized Unicode code points.
 */
export function computeCer(reference: string, hypothesis: string): number {
  const refChars = Array.from(normalizeOcrText(reference))
  const hypChars = Array.from(normalizeOcrText(hypothesis))
  if (refChars.length === 0) return hypChars.length === 0 ? 0 : 1
  return Number((levenshtein(refChars, hypChars) / refChars.length).toFixed(4))
}

/**
 * Word Error Rate (WER) over whitespace-delimited tokens.
 */
export function computeWer(reference: string, hypothesis: string): number {
  const refWords = normalizeOcrText(reference).split(' ').filter(Boolean)
  const hypWords = normalizeOcrText(hypothesis).split(' ').filter(Boolean)
  if (refWords.length === 0) return hypWords.length === 0 ? 0 : 1
  return Number((levenshtein(refWords, hypWords) / refWords.length).toFixed(4))
}
