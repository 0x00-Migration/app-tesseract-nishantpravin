import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { getAppPaths } from '../config/paths'
import {
  insertJob,
  type OcrLang,
  type PreprocessPreset,
  updateJobCompleted,
  updateJobFailed,
  updateJobStage,
} from '../db/sqlite'
import { prepareInferenceImage, validateImageBuffer } from './preprocess'
import { parseTsvOutput } from './tsv'

const MAX_CONCURRENT_OCR = 2
const JOB_TIMEOUT_MS = 60_000
export const ALLOWED_LANGS: readonly OcrLang[] = ['eng', 'chi_sim', 'chi_sim+eng']
export const ALLOWED_PSMS: readonly number[] = [3, 4, 6, 7, 11]
export const ALLOWED_PRESETS: readonly PreprocessPreset[] = ['none', 'clean', 'binarize', 'upscale']

export interface EngineResolution {
  binary: string
  env: Record<string, string>
  bundled: boolean
}

export interface JobEvent {
  jobId: string
  status: string
  stage: string
  error?: string
}

type JobListener = (evt: JobEvent) => void

const listeners = new Map<string, Set<JobListener>>()
const activeProcs = new Set<ReturnType<typeof Bun.spawn>>()

let activeCount = 0
const waitQueue: Array<() => void> = []

async function acquireSlot(): Promise<void> {
  if (activeCount < MAX_CONCURRENT_OCR) {
    activeCount++
    return
  }
  await new Promise<void>((resolve) => waitQueue.push(resolve))
  activeCount++
}

function releaseSlot(): void {
  activeCount = Math.max(0, activeCount - 1)
  const next = waitQueue.shift()
  if (next) next()
}

export function subscribeJobEvents(jobId: string, fn: JobListener): () => void {
  let set = listeners.get(jobId)
  if (!set) {
    set = new Set()
    listeners.set(jobId, set)
  }
  set.add(fn)
  return () => {
    set?.delete(fn)
    if (set && set.size === 0) listeners.delete(jobId)
  }
}

function emitJobEvent(evt: JobEvent): void {
  const set = listeners.get(evt.jobId)
  if (!set) return
  for (const fn of set) {
    try {
      fn(evt)
    } catch {
      // Ignore listener errors
    }
  }
}

export function resolveTesseractEngine(): EngineResolution {
  const paths = getAppPaths()
  const baseEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') baseEnv[k] = v
  }
  baseEnv.TESSDATA_PREFIX = paths.tessdataDir
  baseEnv.OMP_THREAD_LIMIT = '2'

  if (process.platform === 'linux') {
    const vendoredBin = path.join(paths.vendorLinuxDir, 'bin', 'tesseract')
    const vendoredLib = path.join(paths.vendorLinuxDir, 'lib')
    if (existsSync(vendoredBin)) {
      baseEnv.LD_LIBRARY_PATH = baseEnv.LD_LIBRARY_PATH
        ? `${vendoredLib}:${baseEnv.LD_LIBRARY_PATH}`
        : vendoredLib
      return { binary: vendoredBin, env: baseEnv, bundled: true }
    }
    return { binary: 'tesseract', env: baseEnv, bundled: false }
  }

  if (process.platform === 'win32') {
    const candidates = [
      process.env.TESSERACT_BIN,
      path.join(paths.bundleRoot, 'vendor', 'win32-x64', 'tesseract.exe'),
      'C:\\Program Files\\Tesseract-OCR\\tesseract.exe',
      'C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe',
    ].filter((c): c is string => Boolean(c))

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return { binary: candidate, env: baseEnv, bundled: false }
      }
    }
    return { binary: 'tesseract.exe', env: baseEnv, bundled: false }
  }

  return { binary: 'tesseract', env: baseEnv, bundled: false }
}

export async function checkTesseractHealth(): Promise<{
  ok: boolean
  version: string | null
  bundled: boolean
  binary: string
  tessdataOk: boolean
  missingAssets: string[]
}> {
  const paths = getAppPaths()
  const required = [
    path.join(paths.tessdataDir, 'eng.traineddata'),
    path.join(paths.tessdataDir, 'chi_sim.traineddata'),
    path.join(paths.tessdataDir, 'pdf.ttf'),
    path.join(paths.tessdataDir, 'configs', 'pdf'),
  ]
  const missingAssets = required.filter((f) => !existsSync(f)).map((f) => path.relative(paths.bundleRoot, f))
  const engine = resolveTesseractEngine()

  try {
    const proc = Bun.spawn([engine.binary, '--version'], {
      env: engine.env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const firstLine = (stdout || stderr).split(/\r?\n/)[0]?.trim() || null
    return {
      ok: code === 0 && missingAssets.length === 0,
      version: firstLine,
      bundled: engine.bundled,
      binary: engine.binary,
      tessdataOk: missingAssets.length === 0,
      missingAssets,
    }
  } catch (err) {
    return {
      ok: false,
      version: err instanceof Error ? err.message : 'Engine not found',
      bundled: engine.bundled,
      binary: engine.binary,
      tessdataOk: missingAssets.length === 0,
      missingAssets,
    }
  }
}

export interface DirectInferResult {
  text: string
  words: ReturnType<typeof parseTsvOutput>['words']
  wordCount: number
  meanConf: number
  p10Conf: number
  minConf: number
  lowConfCount: number
  inferenceMs: number
  pdfBuffer: Uint8Array
}

/**
 * Executes a single-pass Tesseract 5 LSTM OCR invocation emitting TXT, TSV, and searchable PDF.
 */
export async function runTesseractCli(opts: {
  inputImagePath: string
  workDir: string
  lang: OcrLang
  psm: number
}): Promise<DirectInferResult> {
  const engine = resolveTesseractEngine()
  const outBase = path.join(opts.workDir, 'result')

  const args = [
    engine.binary,
    opts.inputImagePath,
    outBase,
    '--oem',
    '1',
    '--psm',
    String(opts.psm),
    '-l',
    opts.lang,
    '--user-dpi',
    '300',
    'txt',
    'tsv',
    'pdf',
  ]

  const started = performance.now()
  const proc = Bun.spawn(args, {
    env: engine.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  activeProcs.add(proc)

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill('SIGKILL')
    } catch {
      // Ignore
    }
  }, JOB_TIMEOUT_MS)

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const inferenceMs = Math.round(performance.now() - started)

    if (timedOut) {
      throw new Error(`Tesseract inference timed out after ${JOB_TIMEOUT_MS / 1000}s`)
    }
    if (code !== 0) {
      throw new Error(`Tesseract exited with code ${code}: ${(stderr || stdout).trim()}`)
    }

    const txtPath = `${outBase}.txt`
    const tsvPath = `${outBase}.tsv`
    const pdfPath = `${outBase}.pdf`

    if (!existsSync(txtPath) || !existsSync(tsvPath) || !existsSync(pdfPath)) {
      throw new Error('Tesseract completed without producing expected txt/tsv/pdf outputs')
    }

    const text = readFileSync(txtPath, 'utf8').replace(/\r\n/g, '\n').trimEnd()
    const tsv = readFileSync(tsvPath, 'utf8')
    const pdfBuffer = new Uint8Array(readFileSync(pdfPath))
    const pdfMagic = new TextDecoder().decode(pdfBuffer.slice(0, 5))
    if (pdfMagic !== '%PDF-') {
      throw new Error('Generated PDF output failed %PDF- signature check')
    }

    const parsed = parseTsvOutput(tsv)
    return {
      text,
      words: parsed.words,
      wordCount: parsed.wordCount,
      meanConf: parsed.meanConf,
      p10Conf: parsed.p10Conf,
      minConf: parsed.minConf,
      lowConfCount: parsed.lowConfCount,
      inferenceMs,
      pdfBuffer,
    }
  } finally {
    clearTimeout(timer)
    activeProcs.delete(proc)
  }
}

export async function createAndRunOcrJob(params: {
  filename: string
  buffer: Uint8Array
  lang: OcrLang
  psm: number
  preprocess: PreprocessPreset
  awaitCompletion?: boolean
}): Promise<{ jobId: string }> {
  const paths = getAppPaths()
  const validated = await validateImageBuffer(params.buffer)
  const jobId = crypto.randomUUID()
  const safeExt = validated.ext
  const storedImagePath = path.join(paths.uploadsDir, `${jobId}.${safeExt}`)
  await Bun.write(storedImagePath, params.buffer)

  insertJob({
    id: jobId,
    filename: params.filename,
    mimeType: validated.mimeType,
    imageWidth: validated.width,
    imageHeight: validated.height,
    lang: params.lang,
    psm: params.psm,
    preprocess: params.preprocess,
    status: 'queued',
    stage: 'queued',
    recognizedText: '',
    words: [],
    wordCount: 0,
    meanConf: 0,
    p10Conf: 0,
    minConf: 0,
    lowConfCount: 0,
    preprocessMs: 0,
    inferenceMs: 0,
    pdfSizeBytes: 0,
    imagePath: storedImagePath,
    pdfPath: null,
    errorMessage: null,
    createdAt: new Date().toISOString(),
  })

  const workPromise = executeJobAsync(jobId, params.buffer, validated.width, params.lang, params.psm, params.preprocess)
  if (params.awaitCompletion) {
    await workPromise
  } else {
    void workPromise
  }

  return { jobId }
}

async function executeJobAsync(
  jobId: string,
  sourceBuffer: Uint8Array,
  srcWidth: number,
  lang: OcrLang,
  psm: number,
  preprocess: PreprocessPreset,
): Promise<void> {
  const paths = getAppPaths()
  const workDir = path.join(paths.tmpDir, jobId)
  await acquireSlot()

  try {
    mkdirSync(workDir, { recursive: true })
    updateJobStage(jobId, 'running', 'preprocessing')
    emitJobEvent({ jobId, status: 'running', stage: 'preprocessing' })

    const inputPath = path.join(workDir, preprocess === 'none' ? 'input.raw' : 'input.png')
    const prep = await prepareInferenceImage(sourceBuffer, inputPath, preprocess, srcWidth)

    updateJobStage(jobId, 'running', 'inferring')
    emitJobEvent({ jobId, status: 'running', stage: 'inferring' })

    const result = await runTesseractCli({
      inputImagePath: inputPath,
      workDir,
      lang,
      psm,
    })

    updateJobStage(jobId, 'running', 'parsing')
    emitJobEvent({ jobId, status: 'running', stage: 'parsing' })

    const finalPdfPath = path.join(paths.outputsDir, `${jobId}.pdf`)
    const tmpPdfPath = path.join(workDir, 'result.pdf')
    try {
      renameSync(tmpPdfPath, finalPdfPath)
    } catch {
      await Bun.write(finalPdfPath, result.pdfBuffer)
    }
    const pdfSizeBytes = statSync(finalPdfPath).size

    updateJobCompleted(jobId, {
      imageWidth: prep.width || srcWidth,
      imageHeight: prep.height || 0,
      recognizedText: result.text,
      words: result.words,
      wordCount: result.wordCount,
      meanConf: result.meanConf,
      p10Conf: result.p10Conf,
      minConf: result.minConf,
      lowConfCount: result.lowConfCount,
      preprocessMs: prep.preprocessMs,
      inferenceMs: result.inferenceMs,
      pdfSizeBytes,
      pdfPath: finalPdfPath,
    })

    emitJobEvent({ jobId, status: 'completed', stage: 'completed' })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'OCR execution failed'
    updateJobFailed(jobId, message)
    emitJobEvent({ jobId, status: 'failed', stage: 'failed', error: message })
  } finally {
    rmSync(workDir, { recursive: true, force: true })
    releaseSlot()
  }
}

export function shutdownOcrProcesses(): void {
  for (const proc of activeProcs) {
    try {
      proc.kill('SIGTERM')
    } catch {
      // Ignore
    }
  }
}
