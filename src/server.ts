import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { getAppPaths } from './config/paths'
import {
  deleteJobById,
  getDb,
  getJobById,
  getLatestBenchmarkRun,
  listJobs,
  type OcrLang,
  type PreprocessPreset,
  saveBenchmarkRun,
} from './db/sqlite'
import { computeCer, computeWer } from './ocr/metrics'
import { ImageValidationError, prepareInferenceImage, validateImageBuffer } from './ocr/preprocess'
import {
  ALLOWED_LANGS,
  ALLOWED_PRESETS,
  ALLOWED_PSMS,
  checkTesseractHealth,
  createAndRunOcrJob,
  runTesseractCli,
  shutdownOcrProcesses,
  subscribeJobEvents,
} from './ocr/runner'

interface FixtureManifestItem {
  id: string
  label: string
  filename: string
  defaultLang: OcrLang
  description: string
  groundTruthFile: string
}

const FIXTURE_CATALOG: FixtureManifestItem[] = [
  {
    id: 'en_clean',
    label: 'English Printed Document (Clean)',
    filename: 'en_clean.png',
    defaultLang: 'eng',
    description: 'Clean 300-DPI English technical paragraph for baseline LSTM accuracy.',
    groundTruthFile: 'en_clean.txt',
  },
  {
    id: 'en_noisy',
    label: 'English Degraded Scan (Low Contrast)',
    filename: 'en_noisy.png',
    defaultLang: 'eng',
    description: 'Low-contrast noisy scan ideal for testing sharp CV preprocessing.',
    groundTruthFile: 'en_noisy.txt',
  },
  {
    id: 'zh_clean',
    label: 'Simplified Chinese Document (简体中文)',
    filename: 'zh_clean.png',
    defaultLang: 'chi_sim',
    description: 'Clean Simplified Chinese paragraph for chi_sim LSTM verification.',
    groundTruthFile: 'zh_clean.txt',
  },
  {
    id: 'en_zh_mixed',
    label: 'Bilingual EN + ZH Technical Note',
    filename: 'en_zh_mixed.png',
    defaultLang: 'chi_sim+eng',
    description: 'Mixed English and Simplified Chinese document for multi-script OCR.',
    groundTruthFile: 'en_zh_mixed.txt',
  },
  {
    id: 'blank_noise',
    label: 'Blank / No-Text Gradient (Edge Case)',
    filename: 'blank_noise.png',
    defaultLang: 'eng',
    description: 'Text-free image verifying zero-word graceful handling.',
    groundTruthFile: 'blank_noise.txt',
  },
]

function sanitizeLang(raw: unknown): OcrLang {
  const val = String(raw || 'eng') as OcrLang
  return ALLOWED_LANGS.includes(val) ? val : 'eng'
}

function sanitizePsm(raw: unknown): number {
  const num = Number(raw)
  return ALLOWED_PSMS.includes(num) ? num : 3
}

function sanitizePreset(raw: unknown): PreprocessPreset {
  const val = String(raw || 'none') as PreprocessPreset
  return ALLOWED_PRESETS.includes(val) ? val : 'none'
}

function loadFixtureBytes(
  fixtureId: string,
): { item: FixtureManifestItem; imgPath: string; bytes: Uint8Array } | null {
  const item = FIXTURE_CATALOG.find((f) => f.id === fixtureId)
  if (!item) return null
  const paths = getAppPaths()
  const imgPath = path.join(paths.fixturesDir, 'images', item.filename)
  if (!existsSync(imgPath)) return null
  return { item, imgPath, bytes: new Uint8Array(readFileSync(imgPath)) }
}

function loadGroundTruth(item: FixtureManifestItem): string {
  const paths = getAppPaths()
  const gtPath = path.join(paths.fixturesDir, 'ground_truth', item.groundTruthFile)
  if (!existsSync(gtPath)) return ''
  return readFileSync(gtPath, 'utf8').trim()
}

async function runDeterministicBenchmark(): Promise<{
  id: string
  engineVersion: string
  createdAt: string
  cases: Array<{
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
  }>
}> {
  const paths = getAppPaths()
  const health = await checkTesseractHealth()
  if (!health.ok) {
    throw new Error(`OCR engine unavailable: ${health.version ?? 'unknown error'}`)
  }

  const targets: Array<{ fixtureId: string; lang: OcrLang; preprocess: PreprocessPreset }> = [
    { fixtureId: 'en_clean', lang: 'eng', preprocess: 'none' },
    { fixtureId: 'en_noisy', lang: 'eng', preprocess: 'none' },
    { fixtureId: 'en_noisy', lang: 'eng', preprocess: 'clean' },
    { fixtureId: 'en_noisy', lang: 'eng', preprocess: 'binarize' },
    { fixtureId: 'zh_clean', lang: 'chi_sim', preprocess: 'none' },
    { fixtureId: 'en_zh_mixed', lang: 'chi_sim+eng', preprocess: 'none' },
    { fixtureId: 'blank_noise', lang: 'eng', preprocess: 'none' },
  ]

  const cases = []
  for (const t of targets) {
    const loaded = loadFixtureBytes(t.fixtureId)
    if (!loaded) continue
    const gt = loadGroundTruth(loaded.item)
    const validated = await validateImageBuffer(loaded.bytes)
    const benchWork = path.join(paths.tmpDir, `bench-${crypto.randomUUID()}`)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(benchWork, { recursive: true })
    try {
      const inputPath = path.join(benchWork, t.preprocess === 'none' ? 'input.raw' : 'input.png')
      const prep = await prepareInferenceImage(loaded.bytes, inputPath, t.preprocess, validated.width)
      const res = await runTesseractCli({
        inputImagePath: inputPath,
        workDir: benchWork,
        lang: t.lang,
        psm: 3,
      })
      cases.push({
        fixtureId: t.fixtureId,
        lang: t.lang,
        preprocess: t.preprocess,
        cer: computeCer(gt, res.text),
        wer: computeWer(gt, res.text),
        meanConf: res.meanConf,
        wordCount: res.wordCount,
        preprocessMs: prep.preprocessMs,
        inferenceMs: res.inferenceMs,
        totalMs: prep.preprocessMs + res.inferenceMs,
        pdfValid: res.pdfBuffer.byteLength > 100,
      })
    } finally {
      rmSync(benchWork, { recursive: true, force: true })
    }
  }

  const runId = crypto.randomUUID()
  const createdAt = new Date().toISOString()
  const engineVersion = health.version ?? 'tesseract'
  saveBenchmarkRun({
    id: runId,
    engineVersion,
    resultsJson: JSON.stringify(cases),
    createdAt,
  })

  return { id: runId, engineVersion, createdAt, cases }
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
}

function serveStaticWeb(pathname: string): Response {
  const paths = getAppPaths()
  const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const candidate = path.resolve(paths.webDistDir, cleanRel)

  if (candidate.startsWith(paths.webDistDir) && existsSync(candidate)) {
    const ext = path.extname(candidate).toLowerCase()
    return new Response(Bun.file(candidate), {
      headers: { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' },
    })
  }

  const fallbackIndex = path.join(paths.webDistDir, 'index.html')
  if (existsSync(fallbackIndex)) {
    return new Response(Bun.file(fallbackIndex), {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
  }

  return new Response('Frontend build missing. Run: bun run build:web', { status: 503 })
}

export function createAppServer(port = Number(process.env.PORT) || 3000) {
  const paths = getAppPaths()
  getDb()

  const server = Bun.serve({
    port,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const { pathname } = url

      try {
        if (pathname === '/api/health' && request.method === 'GET') {
          const health = await checkTesseractHealth()
          return Response.json({
            ...health,
            dataRoot: paths.dataRoot,
            bundleRoot: paths.bundleRoot,
          })
        }

        if (pathname === '/api/fixtures' && request.method === 'GET') {
          const available = FIXTURE_CATALOG.map((item) => ({
            ...item,
            available: existsSync(path.join(paths.fixturesDir, 'images', item.filename)),
          }))
          return Response.json({ fixtures: available })
        }

        if (pathname.startsWith('/api/fixtures/') && pathname.endsWith('/image') && request.method === 'GET') {
          const id = pathname.slice('/api/fixtures/'.length, -'/image'.length)
          const loaded = loadFixtureBytes(id)
          if (!loaded) return Response.json({ error: 'Fixture not found' }, { status: 404 })
          return new Response(Bun.file(loaded.imgPath), { headers: { 'Content-Type': 'image/png' } })
        }

        if (pathname === '/api/ocr' && request.method === 'POST') {
          const contentType = request.headers.get('content-type') || ''
          const jobIds: string[] = []

          if (contentType.includes('multipart/form-data')) {
            const form = await request.formData()
            const lang = sanitizeLang(form.get('lang'))
            const psm = sanitizePsm(form.get('psm'))
            const preprocess = sanitizePreset(form.get('preprocess'))
            const awaitDone = form.get('await') === 'true'
            const files = form.getAll('files')
            const single = form.get('file')
            const allFiles = [...files, ...(single ? [single] : [])].filter(
              (f): f is File => f instanceof File,
            )

            if (allFiles.length === 0) {
              return Response.json({ error: 'No image file provided.', code: 'NO_FILES' }, { status: 400 })
            }

            for (const file of allFiles.slice(0, 10)) {
              const buf = new Uint8Array(await file.arrayBuffer())
              const { jobId } = await createAndRunOcrJob({
                filename: file.name || 'upload.png',
                buffer: buf,
                lang,
                psm,
                preprocess,
                awaitCompletion: awaitDone,
              })
              jobIds.push(jobId)
            }

            const job = jobIds.length === 1 && awaitDone ? getJobById(jobIds[0]) : null
            return Response.json({ jobIds, jobId: jobIds[0], job }, { status: awaitDone ? 200 : 202 })
          }

          const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
          const lang = sanitizeLang(body.lang)
          const psm = sanitizePsm(body.psm)
          const preprocess = sanitizePreset(body.preprocess)
          const awaitDone = Boolean(body.await)

          let filename = 'sample.png'
          let buf: Uint8Array | null = null

          if (typeof body.fixtureId === 'string' && body.fixtureId) {
            const loaded = loadFixtureBytes(body.fixtureId)
            if (!loaded) {
              return Response.json({ error: 'Unknown fixtureId', code: 'NOT_FOUND' }, { status: 404 })
            }
            filename = loaded.item.filename
            buf = loaded.bytes
          } else if (typeof body.sourceJobId === 'string' && body.sourceJobId) {
            const existing = getJobById(body.sourceJobId)
            if (!existing || !existsSync(existing.imagePath)) {
              return Response.json({ error: 'Source job image not found', code: 'NOT_FOUND' }, { status: 404 })
            }
            filename = existing.filename
            buf = new Uint8Array(readFileSync(existing.imagePath))
          }

          if (!buf) {
            return Response.json({ error: 'Provide multipart files or fixtureId/sourceJobId', code: 'BAD_REQUEST' }, { status: 400 })
          }

          const { jobId } = await createAndRunOcrJob({
            filename,
            buffer: buf,
            lang,
            psm,
            preprocess,
            awaitCompletion: awaitDone,
          })
          const job = awaitDone ? getJobById(jobId) : null
          return Response.json({ jobIds: [jobId], jobId, job }, { status: awaitDone ? 200 : 202 })
        }

        if (pathname.startsWith('/api/ocr/') && pathname.endsWith('/stream') && request.method === 'GET') {
          const jobId = pathname.slice('/api/ocr/'.length, -'/stream'.length)
          const job = getJobById(jobId)
          if (!job) return Response.json({ error: 'Job not found' }, { status: 404 })

          const encoder = new TextEncoder()
          let cleanup: (() => void) | null = null

          const stream = new ReadableStream({
            start(controller) {
              const send = (payload: unknown) => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
              }

              send({ jobId, status: job.status, stage: job.stage, error: job.errorMessage ?? undefined })
              if (job.status === 'completed' || job.status === 'failed') {
                controller.close()
                return
              }

              cleanup = subscribeJobEvents(jobId, (evt) => {
                send(evt)
                if (evt.status === 'completed' || evt.status === 'failed') {
                  cleanup?.()
                  try {
                    controller.close()
                  } catch {
                    // Already closed
                  }
                }
              })
            },
            cancel() {
              cleanup?.()
            },
          })

          return new Response(stream, {
            headers: {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            },
          })
        }

        if (pathname === '/api/jobs' && request.method === 'GET') {
          const q = url.searchParams.get('q') || ''
          const lang = url.searchParams.get('lang') || ''
          return Response.json({ jobs: listJobs(q, lang) })
        }

        if (pathname.startsWith('/api/jobs/') && pathname.endsWith('/pdf') && request.method === 'GET') {
          const id = pathname.slice('/api/jobs/'.length, -'/pdf'.length)
          const job = getJobById(id)
          if (!job || !job.pdfPath || !existsSync(job.pdfPath)) {
            return Response.json({ error: 'Searchable PDF not found' }, { status: 404 })
          }
          const safeBase = job.filename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9._-]/g, '_')
          return new Response(Bun.file(job.pdfPath), {
            headers: {
              'Content-Type': 'application/pdf',
              'Content-Disposition': `attachment; filename="${safeBase || 'ocr'}-searchable.pdf"`,
            },
          })
        }

        if (pathname.startsWith('/api/jobs/') && pathname.endsWith('/image') && request.method === 'GET') {
          const id = pathname.slice('/api/jobs/'.length, -'/image'.length)
          const job = getJobById(id)
          if (!job || !existsSync(job.imagePath)) {
            return Response.json({ error: 'Source image not found' }, { status: 404 })
          }
          return new Response(Bun.file(job.imagePath), {
            headers: { 'Content-Type': job.mimeType || 'image/png' },
          })
        }

        if (pathname.startsWith('/api/jobs/') && request.method === 'GET') {
          const id = pathname.slice('/api/jobs/'.length)
          const job = getJobById(id)
          if (!job) return Response.json({ error: 'Job not found' }, { status: 404 })
          return Response.json({ job })
        }

        if (pathname.startsWith('/api/jobs/') && request.method === 'DELETE') {
          const id = pathname.slice('/api/jobs/'.length)
          const deleted = deleteJobById(id)
          if (!deleted) return Response.json({ error: 'Job not found' }, { status: 404 })
          rmSync(deleted.imagePath, { force: true })
          if (deleted.pdfPath) rmSync(deleted.pdfPath, { force: true })
          return Response.json({ ok: true, id })
        }

        if (pathname === '/api/benchmark' && request.method === 'GET') {
          const latest = getLatestBenchmarkRun()
          if (!latest) return Response.json({ run: null })
          return Response.json({
            run: {
              id: latest.id,
              engineVersion: latest.engineVersion,
              createdAt: latest.createdAt,
              cases: JSON.parse(latest.resultsJson),
            },
          })
        }

        if (pathname === '/api/benchmark' && request.method === 'POST') {
          const run = await runDeterministicBenchmark()
          return Response.json({ run })
        }

        if (pathname.startsWith('/api/')) {
          return Response.json({ error: 'API route not found' }, { status: 404 })
        }

        return serveStaticWeb(pathname)
      } catch (err) {
        if (err instanceof ImageValidationError) {
          return Response.json({ error: err.message, code: err.code }, { status: err.status })
        }
        const message = err instanceof Error ? err.message : 'Internal server error'
        return Response.json({ error: message, code: 'INTERNAL_ERROR' }, { status: 500 })
      }
    },
  })

  return server
}

if (import.meta.main) {
  const server = createAppServer()
  console.log(`[tesseract-backend] listening on port ${server.port}`)

  const shutdown = () => {
    shutdownOcrProcesses()
    server.stop(true)
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
