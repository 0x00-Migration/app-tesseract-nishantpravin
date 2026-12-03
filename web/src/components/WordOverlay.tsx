import { useState } from 'react'

export interface WordBox {
  text: string
  left: number
  top: number
  width: number
  height: number
  conf: number
  lineNum: number
  blockNum: number
}

interface Props {
  jobId: string
  filename: string
  imageWidth: number
  imageHeight: number
  words: WordBox[]
}

function confColor(conf: number): string {
  if (conf >= 85) return '#16a34a'
  if (conf >= 60) return '#d97706'
  return '#dc2626'
}

export function WordOverlay({ jobId, filename, imageWidth, imageHeight, words }: Props) {
  const [selected, setSelected] = useState<WordBox | null>(null)
  const [showBoxes, setShowBoxes] = useState(true)

  const vw = Math.max(1, imageWidth)
  const vh = Math.max(1, imageHeight)

  return (
    <section aria-label="Word bounding-box and confidence inspection">
      <div className="btn-row" style={{ marginBottom: 12 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
          <input
            type="checkbox"
            checked={showBoxes}
            onChange={(e) => setShowBoxes(e.target.checked)}
          />
          Show TSV Word Bounding Boxes ({words.length} tokens)
        </label>
        <span style={{ fontSize: '0.82rem', color: 'var(--muted)' }}>
          Green ≥ 85% · Amber 60–84% · Red &lt; 60%
        </span>
      </div>

      {selected && (
        <div className="status-banner" role="status">
          Selected Token: <strong>{selected.text}</strong> — Confidence:{' '}
          <strong>{selected.conf.toFixed(1)}%</strong> — Box: ({selected.left}, {selected.top},{' '}
          {selected.width}×{selected.height}px)
        </div>
      )}

      <div className="overlay-stage">
        <img src={`/api/jobs/${encodeURIComponent(jobId)}/image`} alt={`Source preview for ${filename}`} />
        {showBoxes && words.length > 0 && (
          <svg
            className="overlay-svg"
            viewBox={`0 0 ${vw} ${vh}`}
            preserveAspectRatio="none"
            role="img"
            aria-label="OCR word confidence overlay"
          >
            {words.map((w, idx) => {
              const color = confColor(w.conf)
              const isSel = selected === w
              return (
                <rect
                  key={`${idx}-${w.left}-${w.top}`}
                  x={w.left}
                  y={w.top}
                  width={Math.max(2, w.width)}
                  height={Math.max(2, w.height)}
                  fill={isSel ? 'rgba(56, 189, 248, 0.25)' : 'rgba(255, 255, 255, 0.05)'}
                  stroke={color}
                  strokeWidth={isSel ? 3 : 1.5}
                  style={{ cursor: 'pointer' }}
                  onClick={() => setSelected(w)}
                >
                  <title>{`${w.text} (${w.conf.toFixed(1)}%)`}</title>
                </rect>
              )
            })}
          </svg>
        )}
      </div>
    </section>
  )
}
