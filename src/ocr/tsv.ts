import type { WordBox } from '../db/sqlite'

export interface TsvParseSummary {
  words: WordBox[]
  wordCount: number
  meanConf: number
  p10Conf: number
  minConf: number
  lowConfCount: number
}

/**
 * Parses Tesseract TSV output (level 5 = recognized word tokens) into structured
 * bounding boxes and confidence summary statistics.
 */
export function parseTsvOutput(tsvContent: string): TsvParseSummary {
  const lines = tsvContent.split(/\r?\n/)
  const words: WordBox[] = []

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const cols = line.split('\t')
    if (cols.length < 12) continue

    const level = Number(cols[0])
    if (level !== 5) continue

    const text = cols.slice(11).join('\t').trim()
    if (!text) continue

    const conf = Number(cols[10])
    words.push({
      text,
      left: Number(cols[6]) || 0,
      top: Number(cols[7]) || 0,
      width: Number(cols[8]) || 0,
      height: Number(cols[9]) || 0,
      conf: Number.isFinite(conf) ? Math.max(0, conf) : 0,
      lineNum: Number(cols[4]) || 0,
      blockNum: Number(cols[2]) || 0,
    })
  }

  if (words.length === 0) {
    return {
      words: [],
      wordCount: 0,
      meanConf: 0,
      p10Conf: 0,
      minConf: 0,
      lowConfCount: 0,
    }
  }

  const confs = words.map((w) => w.conf).sort((a, b) => a - b)
  const sum = confs.reduce((acc, v) => acc + v, 0)
  const p10Index = Math.max(0, Math.floor((confs.length - 1) * 0.1))
  const lowConfCount = confs.filter((c) => c < 60).length

  return {
    words,
    wordCount: words.length,
    meanConf: Number((sum / words.length).toFixed(2)),
    p10Conf: Number(confs[p10Index].toFixed(2)),
    minConf: Number(confs[0].toFixed(2)),
    lowConfCount,
  }
}
