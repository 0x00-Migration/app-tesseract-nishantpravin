import { useCallback, useEffect, useRef, useState } from 'react'
import { registerAcdeActions } from './acdeActions'
import { WordOverlay, type WordBox } from './components/WordOverlay'

type TabId = 'workspace' | 'overlay' | 'history' | 'benchmark'
type OcrLang = 'eng' | 'chi_sim' | 'chi_sim+eng'
type PreprocessPreset = 'none' | 'clean' | 'binarize' | 'upscale'

interface HealthInfo {
  ok: boolean
  version: string | null
  bundled: boolean
  tessdataOk: boolean
  missingAssets: string[]
}

interface FixtureItem {
  id: string
  label: string
  filename: string
  defaultLang: OcrLang
  description: string
  available: boolean
}

interface OcrJobRecord {
  id: string
  filename: string
  mimeType: string
  imageWidth: number
  imageHeight: number
  lang: OcrLang
  psm: number
  preprocess: PreprocessPreset
  status: 'queued' | 'running' | 'completed' | 'failed'
  stage: string
  recognizedText: string
  words: WordBox[]
  wordCount: number
  meanConf: number
  p10Conf: number
  minConf: number
  lowConfCount: number
  preprocessMs: number
  inferenceMs: number
  pdfSizeBytes: number
  errorMessage: string | null
  createdAt: string
}

interface OcrJobSummary {
  id: string
  filename: string
  lang: OcrLang
  psm: number
  preprocess: PreprocessPreset
  status: string
  wordCount: number
  meanConf: number
  inferenceMs: number
  pdfSizeBytes: number
  textPreview: string
  createdAt: string
}

interface BenchmarkCase {
  fixtureId: string
  lang: OcrLang
  preprocess: PreprocessPreset
  cer: number
  wer: number
  meanConf: number
  wordCount: number
  preprocessMs: number
  inferenceMs: number
  totalMs: number
  pdfValid: boolean
}

interface BenchmarkRun {
  id: string
  engineVersion: string
  createdAt: string
  cases: BenchmarkCase[]
}

export function App() {
  const [tab, setTab] = useState<TabId>('workspace')
  const [health, setHealth] = useState<HealthInfo | null>(null)
  const [fixtures, setFixtures] = useState<FixtureItem[]>([])
  const [lang, setLang] = useState<OcrLang>('eng')
  const [psm, setPsm] = useState<number>(3)
  const [preprocess, setPreprocess] = useState<PreprocessPreset>('none')

  const [selectedFiles, setSelectedFiles] = useState<File[]>([])
  const [dragActive, setDragActive] = useState(false)
  const [isRunning, setIsRunning] = useState(false)
  const [statusText, setStatusText] = useState('Ready. Upload an image or pick a bundled sample.')
  const [errorText, setErrorText] = useState<string | null>(null)

  const [activeJob, setActiveJob] = useState<OcrJobRecord | null>(null)
  const [queueJobs, setQueueJobs] = useState<OcrJobSummary[]>([])

  const [historyJobs, setHistoryJobs] = useState<OcrJobSummary[]>([])
  const [historyQuery, setHistoryQuery] = useState('')
  const [historyLang, setHistoryLang] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<OcrJobSummary | null>(null)

  const [benchmarkRun, setBenchmarkRun] = useState<BenchmarkRun | null>(null)
  const [benchmarkLoading, setBenchmarkLoading] = useState(false)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null)

  const refreshHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/health')
      setHealth(await res.json())
    } catch {
      setHealth({ ok: false, version: 'Backend unreachable', bundled: false, tessdataOk: false, missingAssets: [] })
    }
  }, [])

  const refreshFixtures = useCallback(async () => {
    try {
      const res = await fetch('/api/fixtures')
      const data = await res.json()
      setFixtures(data.fixtures || [])
    } catch {
      setFixtures([])
    }
  }, [])

  const refreshHistory = useCallback(async (q = historyQuery, l = historyLang) => {
    const params = new URLSearchParams()
    if (q.trim()) params.set('q', q.trim())
    if (l.trim()) params.set('lang', l.trim())
    const qs = params.toString()
    const res = await fetch(`/api/jobs${qs ? `?${qs}` : ''}`)
    const data = await res.json()
    setHistoryJobs(data.jobs || [])
    return (data.jobs || []) as OcrJobSummary[]
  }, [historyQuery, historyLang])

  const loadJobDetails = useCallback(async (jobId: string) => {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)
    const data = await res.json()
    if (res.ok && data.job) {
      setActiveJob(data.job)
    }
  }, [])

  useEffect(() => {
    void refreshHealth()
    void refreshFixtures()
    void refreshHistory('', '').then((jobs) => {
      if (jobs.length > 0) {
        void loadJobDetails(jobs[0].id)
      }
    })
    void fetch('/api/benchmark')
      .then((r) => r.json())
      .then((d) => {
        if (d.run) setBenchmarkRun(d.run)
      })
      .catch(() => {})
  }, [refreshHealth, refreshFixtures, refreshHistory, loadJobDetails])

  useEffect(() => {
    let cleanup = () => {}
    void registerAcdeActions({
      onSelectJob: (jobId) => {
        void loadJobDetails(jobId)
      },
      onJobsChanged: () => {
        void refreshHistory()
      },
    }).then((fn) => {
      cleanup = fn
    })
    return () => cleanup()
  }, [loadJobDetails, refreshHistory])

  const watchJobStream = useCallback(
    (jobId: string) =>
      new Promise<void>((resolve) => {
        const es = new EventSource(`/api/ocr/${encodeURIComponent(jobId)}/stream`)
        es.onmessage = (msg) => {
          try {
            const evt = JSON.parse(msg.data) as { status: string; stage: string; error?: string }
            if (evt.status === 'running') {
              setStatusText(`Processing (${evt.stage})...`)
            } else if (evt.status === 'completed') {
              es.close()
              void loadJobDetails(jobId)
              void refreshHistory()
              resolve()
            } else if (evt.status === 'failed') {
              es.close()
              setErrorText(evt.error || 'OCR job failed')
              void loadJobDetails(jobId)
              void refreshHistory()
              resolve()
            }
          } catch {
            // Ignore malformed event
          }
        }
        es.onerror = () => {
          es.close()
          void loadJobDetails(jobId)
          void refreshHistory()
          resolve()
        }
      }),
    [loadJobDetails, refreshHistory],
  )

  async function runUploadedFiles(filesToRun = selectedFiles) {
    if (filesToRun.length === 0) {
      setErrorText('Please choose one or more image files first.')
      return
    }
    setErrorText(null)
    setIsRunning(true)
    setStatusText(`Uploading ${filesToRun.length} image(s) for ${lang} OCR...`)

    try {
      const form = new FormData()
      form.append('lang', lang)
      form.append('psm', String(psm))
      form.append('preprocess', preprocess)
      for (const f of filesToRun) {
        form.append('files', f)
      }

      const res = await fetch('/api/ocr', { method: 'POST', body: form })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Upload rejected')
      }

      const ids = (data.jobIds || [data.jobId]) as string[]
      await Promise.all(ids.map((id) => watchJobStream(id)))
      const latest = await refreshHistory()
      setQueueJobs(latest.filter((j) => ids.includes(j.id)))
      if (ids[0]) {
        const detailRes = await fetch(`/api/jobs/${encodeURIComponent(ids[0])}`)
        const detail = await detailRes.json()
        if (detail.job) {
          setActiveJob(detail.job)
          setStatusText(
            detail.job.wordCount > 0
              ? `Completed: ${detail.job.wordCount} words recognized (mean confidence ${detail.job.meanConf.toFixed(1)}%, ${detail.job.inferenceMs} ms).`
              : `Completed: No text detected in image (${detail.job.inferenceMs} ms).`,
          )
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OCR execution error'
      setErrorText(msg)
      setStatusText('OCR failed.')
    } finally {
      setIsRunning(false)
    }
  }

  async function runFixture(fixture: FixtureItem, overrideLang?: OcrLang) {
    const chosenLang = overrideLang ?? fixture.defaultLang
    setLang(chosenLang)
    setErrorText(null)
    setIsRunning(true)
    setStatusText(`Running ${chosenLang} OCR on sample "${fixture.filename}"...`)

    try {
      const res = await fetch('/api/ocr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fixtureId: fixture.id,
          lang: chosenLang,
          psm,
          preprocess,
          await: true,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.job) {
        throw new Error(data.error || 'Sample OCR failed')
      }
      setActiveJob(data.job)
      await refreshHistory()
      setStatusText(
        data.job.wordCount > 0
          ? `Completed "${fixture.filename}" (${chosenLang}): ${data.job.wordCount} words, ${data.job.meanConf.toFixed(1)}% confidence, ${data.job.inferenceMs} ms.`
          : `Completed "${fixture.filename}": No text detected (${data.job.inferenceMs} ms).`,
      )
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Sample OCR error')
      setStatusText('OCR failed.')
    } finally {
      setIsRunning(false)
    }
  }

  async function handleCopyText() {
    if (!activeJob?.recognizedText) return
    try {
      await navigator.clipboard.writeText(activeJob.recognizedText)
      setStatusText('Copied recognized text to clipboard.')
    } catch {
      if (textAreaRef.current) {
        textAreaRef.current.focus()
        textAreaRef.current.select()
        document.execCommand('copy')
        setStatusText('Copied recognized text to clipboard.')
      }
    }
  }

  async function confirmDeleteJob() {
    if (!deleteTarget) return
    const targetId = deleteTarget.id
    setDeleteTarget(null)
    await fetch(`/api/jobs/${encodeURIComponent(targetId)}`, { method: 'DELETE' })
    if (activeJob?.id === targetId) setActiveJob(null)
    await refreshHistory()
    setStatusText('Deleted OCR job and generated artifacts.')
  }

  async function handleRunBenchmark() {
    setBenchmarkLoading(true)
    setErrorText(null)
    setStatusText('Running deterministic OCR accuracy & preprocessing benchmark...')
    try {
      const res = await fetch('/api/benchmark', { method: 'POST' })
      const data = await res.json()
      if (!res.ok || !data.run) {
        throw new Error(data.error || 'Benchmark failed')
      }
      setBenchmarkRun(data.run)
      setStatusText('Benchmark suite completed.')
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Benchmark failed')
    } finally {
      setBenchmarkLoading(false)
    }
  }

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <h1 className="brand-title">Tesseract OCR Studio</h1>
          <p className="brand-sub">
            Offline LSTM Sequence Recognition · English &amp; Simplified Chinese · Searchable PDF
          </p>
        </div>
        <div
          className={`health-pill ${health?.ok ? 'ok' : 'bad'}`}
          role="status"
          aria-label="OCR engine health"
        >
          {health
            ? health.ok
              ? `Engine Ready · ${health.version}`
              : `Engine Issue · ${health.version || 'Unavailable'}`
            : 'Checking engine...'}
        </div>
      </header>

      <nav className="tab-nav" role="tablist" aria-label="Workspace sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'workspace'}
          className="tab-btn"
          onClick={() => setTab('workspace')}
        >
          OCR Workspace
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'overlay'}
          className="tab-btn"
          onClick={() => setTab('overlay')}
        >
          Word Overlay &amp; Confidence
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className="tab-btn"
          onClick={() => {
            setTab('history')
            void refreshHistory()
          }}
        >
          Job History ({historyJobs.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'benchmark'}
          className="tab-btn"
          onClick={() => setTab('benchmark')}
        >
          Validation &amp; Benchmark
        </button>
      </nav>

      <div className="status-banner" role="status" aria-live="polite">
        {statusText}
      </div>

      {errorText && (
        <div className="status-banner error" role="alert">
          Error: {errorText}
        </div>
      )}

      {tab === 'workspace' && (
        <main className="grid-2">
          <section className="card" aria-label="Input and model configuration">
            <h2>1. Input &amp; Model Settings</h2>

            <div
              className={`dropzone ${dragActive ? 'active' : ''}`}
              onDragOver={(e) => {
                e.preventDefault()
                setDragActive(true)
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragActive(false)
                const dropped = Array.from(e.dataTransfer.files)
                if (dropped.length > 0) setSelectedFiles(dropped)
              }}
            >
              <div className="field">
                <label htmlFor="ocr-file-input">Upload Image(s) (PNG, JPEG, TIFF, WebP, BMP)</label>
                <input
                  id="ocr-file-input"
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/*"
                  onChange={(e) => {
                    const list = Array.from(e.target.files || [])
                    setSelectedFiles(list)
                  }}
                />
              </div>
              {selectedFiles.length > 0 && (
                <p style={{ margin: '6px 0 0', fontSize: '0.84rem' }}>
                  Selected: {selectedFiles.map((f) => f.name).join(', ')}
                </p>
              )}
            </div>

            <div className="field">
              <label htmlFor="ocr-lang-select">Recognition Language</label>
              <select
                id="ocr-lang-select"
                value={lang}
                onChange={(e) => setLang(e.target.value as OcrLang)}
              >
                <option value="eng">English (eng)</option>
                <option value="chi_sim">Chinese Simplified (chi_sim)</option>
                <option value="chi_sim+eng">Mixed Chinese + English (chi_sim+eng)</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="ocr-psm-select">Page Segmentation Mode (PSM)</label>
              <select
                id="ocr-psm-select"
                value={psm}
                onChange={(e) => setPsm(Number(e.target.value))}
              >
                <option value={3}>PSM 3 — Auto page segmentation (Default)</option>
                <option value={6}>PSM 6 — Single uniform text block</option>
                <option value={4}>PSM 4 — Single column variable sizes</option>
                <option value={11}>PSM 11 — Sparse text / labels</option>
                <option value={7}>PSM 7 — Single text line</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="ocr-preprocess-select">CV Preprocessing Pipeline (sharp)</label>
              <select
                id="ocr-preprocess-select"
                value={preprocess}
                onChange={(e) => setPreprocess(e.target.value as PreprocessPreset)}
              >
                <option value="none">None (Raw CLI parity)</option>
                <option value="clean">Document Clean (EXIF + Grayscale + Normalize)</option>
                <option value="binarize">High-Contrast Binarize (Threshold 145)</option>
                <option value="upscale">2x Lanczos Upscale + Sharpen</option>
              </select>
            </div>

            <div className="btn-row" style={{ marginBottom: 16 }}>
              <button
                type="button"
                className="primary"
                disabled={isRunning || selectedFiles.length === 0}
                onClick={() => void runUploadedFiles()}
              >
                {isRunning ? 'Recognizing...' : 'Run OCR'}
              </button>
              {activeJob && (
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    setErrorText(null)
                    setIsRunning(true)
                    setStatusText(`Re-running "${activeJob.filename}" with ${lang} / ${preprocess}...`)
                    void fetch('/api/ocr', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        sourceJobId: activeJob.id,
                        lang,
                        psm,
                        preprocess,
                        await: true,
                      }),
                    })
                      .then((r) => r.json())
                      .then((d) => {
                        if (d.job) {
                          setActiveJob(d.job)
                          void refreshHistory()
                          setStatusText(
                            `Re-run complete (${d.job.lang}, ${d.job.preprocess}): ${d.job.wordCount} words, ${d.job.meanConf.toFixed(1)}% conf.`,
                          )
                        } else {
                          setErrorText(d.error || 'Re-run failed')
                        }
                      })
                      .finally(() => setIsRunning(false))
                  }}
                >
                  Re-run Active Image
                </button>
              )}
            </div>

            <h3>Quick Sample Fixtures (Offline)</h3>
            <div className="fixture-chips">
              {fixtures
                .filter((f) => f.available)
                .map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    disabled={isRunning}
                    title={f.description}
                    onClick={() => void runFixture(f)}
                  >
                    {f.filename} ({f.defaultLang})
                  </button>
                ))}
            </div>

            {queueJobs.length > 1 && (
              <div>
                <h3>Last Batch Queue</h3>
                <ul className="queue-list">
                  {queueJobs.map((qj) => (
                    <li key={qj.id} className="queue-item">
                      <span>
                        {qj.filename} ({qj.wordCount} words)
                      </span>
                      <button type="button" onClick={() => void loadJobDetails(qj.id)}>
                        View
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="card" aria-label="Recognized output and PDF export">
            <div className="btn-row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>
                2. OCR Result {activeJob ? `— ${activeJob.filename}` : ''}
              </h2>
              <div className="btn-row">
                <button
                  type="button"
                  disabled={!activeJob || !activeJob.recognizedText}
                  onClick={() => void handleCopyText()}
                >
                  Copy Text
                </button>
                {activeJob && activeJob.pdfSizeBytes > 0 && (
                  <a
                    className="btn-link"
                    href={`/api/jobs/${encodeURIComponent(activeJob.id)}/pdf`}
                    download
                  >
                    Export Searchable PDF
                  </a>
                )}
              </div>
            </div>

            {activeJob ? (
              <>
                <div className="metrics-grid">
                  <div className="metric-box">
                    <div className="metric-label">Language / Preset</div>
                    <div className="metric-val">
                      {activeJob.lang} / {activeJob.preprocess}
                    </div>
                  </div>
                  <div className="metric-box">
                    <div className="metric-label">Words</div>
                    <div className="metric-val">{activeJob.wordCount}</div>
                  </div>
                  <div className="metric-box">
                    <div className="metric-label">Mean Confidence</div>
                    <div className="metric-val">{activeJob.meanConf.toFixed(1)}%</div>
                  </div>
                  <div className="metric-box">
                    <div className="metric-label">Inference Latency</div>
                    <div className="metric-val">{activeJob.inferenceMs} ms</div>
                  </div>
                  <div className="metric-box">
                    <div className="metric-label">PDF Size</div>
                    <div className="metric-val">
                      {(activeJob.pdfSizeBytes / 1024).toFixed(1)} KB
                    </div>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="ocr-output-text">Recognized UTF-8 Text</label>
                  <textarea
                    id="ocr-output-text"
                    ref={textAreaRef}
                    className="ocr-textarea"
                    readOnly
                    value={
                      activeJob.status === 'failed'
                        ? `Error: ${activeJob.errorMessage || 'Failed'}`
                        : activeJob.recognizedText || '(No text detected)'
                    }
                  />
                </div>
              </>
            ) : (
              <p style={{ color: 'var(--muted)' }}>
                Upload an image or click a sample fixture on the left to run LSTM OCR.
              </p>
            )}
          </section>
        </main>
      )}

      {tab === 'overlay' && (
        <main className="card">
          <h2>Word Bounding-Box &amp; Confidence Inspector</h2>
          {activeJob ? (
            <WordOverlay
              jobId={activeJob.id}
              filename={activeJob.filename}
              imageWidth={activeJob.imageWidth}
              imageHeight={activeJob.imageHeight}
              words={activeJob.words || []}
            />
          ) : (
            <p style={{ color: 'var(--muted)' }}>Run an OCR job first to inspect word bounding boxes.</p>
          )}
        </main>
      )}

      {tab === 'history' && (
        <main className="card">
          <h2>Persistent OCR Job History</h2>
          <div className="btn-row" style={{ marginBottom: 14 }}>
            <div className="field" style={{ flex: '1 1 240px', marginBottom: 0 }}>
              <label htmlFor="history-search-input">Search Recognized Text or Filename</label>
              <input
                id="history-search-input"
                type="search"
                placeholder="Filter jobs..."
                value={historyQuery}
                onChange={(e) => {
                  const val = e.target.value
                  setHistoryQuery(val)
                  void refreshHistory(val, historyLang)
                }}
              />
            </div>
            <div className="field" style={{ width: 200, marginBottom: 0 }}>
              <label htmlFor="history-lang-filter">Filter by Language</label>
              <select
                id="history-lang-filter"
                value={historyLang}
                onChange={(e) => {
                  const val = e.target.value
                  setHistoryLang(val)
                  void refreshHistory(historyQuery, val)
                }}
              >
                <option value="">All Languages</option>
                <option value="eng">English (eng)</option>
                <option value="chi_sim">Chinese (chi_sim)</option>
                <option value="chi_sim+eng">Mixed (chi_sim+eng)</option>
              </select>
            </div>
          </div>

          {historyJobs.length === 0 ? (
            <p style={{ color: 'var(--muted)' }}>No saved OCR jobs match your filter.</p>
          ) : (
            <ul className="history-list">
              {historyJobs.map((item) => (
                <li key={item.id} className="history-item">
                  <div style={{ flex: '1 1 320px' }}>
                    <strong>{item.filename}</strong> · {item.lang} · {item.preprocess} ·{' '}
                    {item.wordCount} words ({item.meanConf.toFixed(1)}%)
                    <div style={{ fontSize: '0.82rem', color: 'var(--muted)', marginTop: 4 }}>
                      {item.textPreview || '(Empty text)'}
                    </div>
                  </div>
                  <div className="btn-row">
                    <button
                      type="button"
                      onClick={() => {
                        void loadJobDetails(item.id)
                        setTab('workspace')
                      }}
                    >
                      Open
                    </button>
                    {item.pdfSizeBytes > 0 && (
                      <a
                        className="btn-link"
                        href={`/api/jobs/${encodeURIComponent(item.id)}/pdf`}
                        download
                      >
                        PDF
                      </a>
                    )}
                    <button
                      type="button"
                      className="danger"
                      aria-label={`Delete ${item.filename}`}
                      onClick={() => setDeleteTarget(item)}
                    >
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </main>
      )}

      {tab === 'benchmark' && (
        <main className="card">
          <div className="btn-row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
            <div>
              <h2 style={{ margin: 0 }}>Deterministic ML Validation &amp; Benchmark Suite</h2>
              <p className="brand-sub">
                Measures live CER, WER, TSV confidence, and preprocessing ablation on bundled fixtures.
              </p>
            </div>
            <button
              type="button"
              className="primary"
              disabled={benchmarkLoading}
              onClick={() => void handleRunBenchmark()}
            >
              {benchmarkLoading ? 'Running Suite...' : 'Run Validation Benchmark'}
            </button>
          </div>

          {benchmarkRun ? (
            <>
              <p style={{ fontSize: '0.85rem', color: 'var(--muted)' }}>
                Engine: <strong>{benchmarkRun.engineVersion}</strong> · Recorded:{' '}
                {new Date(benchmarkRun.createdAt).toLocaleString()}
              </p>
              <div style={{ overflowX: 'auto' }}>
                <table>
                  <thead>
                    <tr>
                      <th>Fixture</th>
                      <th>Lang</th>
                      <th>Preprocess</th>
                      <th>CER</th>
                      <th>WER</th>
                      <th>Mean Conf</th>
                      <th>Words</th>
                      <th>Preprocess</th>
                      <th>Inference</th>
                      <th>PDF</th>
                    </tr>
                  </thead>
                  <tbody>
                    {benchmarkRun.cases.map((c, idx) => (
                      <tr key={`${c.fixtureId}-${c.preprocess}-${idx}`}>
                        <td>{c.fixtureId}</td>
                        <td>{c.lang}</td>
                        <td>{c.preprocess}</td>
                        <td>{(c.cer * 100).toFixed(2)}%</td>
                        <td>{(c.wer * 100).toFixed(2)}%</td>
                        <td>{c.meanConf.toFixed(1)}%</td>
                        <td>{c.wordCount}</td>
                        <td>{c.preprocessMs} ms</td>
                        <td>{c.inferenceMs} ms</td>
                        <td>{c.pdfValid ? 'Valid PDF' : 'Missing'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <p style={{ color: 'var(--muted)' }}>
              Click &ldquo;Run Validation Benchmark&rdquo; to evaluate accuracy and latency on the live engine.
            </p>
          )}
        </main>
      )}

      {deleteTarget && (
        <>
          <div className="modal-backdrop" onClick={() => setDeleteTarget(null)} />
          <dialog open className="modal-dialog" aria-labelledby="delete-dialog-title">
            <h3 id="delete-dialog-title" style={{ marginTop: 0 }}>
              Delete OCR Job?
            </h3>
            <p style={{ fontSize: '0.9rem' }}>
              Remove <strong>{deleteTarget.filename}</strong> and its stored searchable PDF from{' '}
              <code>ACDE_APP_DATA</code>?
            </p>
            <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setDeleteTarget(null)}>
                Cancel
              </button>
              <button type="button" className="danger" onClick={() => void confirmDeleteJob()}>
                Confirm Delete
              </button>
            </div>
          </dialog>
        </>
      )}
    </div>
  )
}
