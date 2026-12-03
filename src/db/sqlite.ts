import { Database } from 'bun:sqlite'
import { readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { getAppPaths } from '../config/paths'

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed'
export type OcrLang = 'eng' | 'chi_sim' | 'chi_sim+eng'
export type PreprocessPreset = 'none' | 'clean' | 'binarize' | 'upscale'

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

export interface OcrJobRecord {
  id: string
  filename: string
  mimeType: string
  imageWidth: number
  imageHeight: number
  lang: OcrLang
  psm: number
  preprocess: PreprocessPreset
  status: JobStatus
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
  imagePath: string
  pdfPath: string | null
  errorMessage: string | null
  createdAt: string
}

export interface OcrJobSummary {
  id: string
  filename: string
  mimeType: string
  imageWidth: number
  imageHeight: number
  lang: OcrLang
  psm: number
  preprocess: PreprocessPreset
  status: JobStatus
  stage: string
  wordCount: number
  meanConf: number
  inferenceMs: number
  pdfSizeBytes: number
  textPreview: string
  errorMessage: string | null
  createdAt: string
}

export interface BenchmarkRunRecord {
  id: string
  engineVersion: string
  resultsJson: string
  createdAt: string
}

let dbInstance: Database | null = null

export function getDb(): Database {
  if (dbInstance) return dbInstance

  const paths = getAppPaths()
  const db = new Database(paths.dbFile, { create: true })
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA synchronous = NORMAL;')

  db.exec(`
    CREATE TABLE IF NOT EXISTS ocr_jobs (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      image_width INTEGER NOT NULL,
      image_height INTEGER NOT NULL,
      lang TEXT NOT NULL,
      psm INTEGER NOT NULL,
      preprocess TEXT NOT NULL,
      status TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'queued',
      recognized_text TEXT NOT NULL DEFAULT '',
      words_json TEXT NOT NULL DEFAULT '[]',
      word_count INTEGER NOT NULL DEFAULT 0,
      mean_conf REAL NOT NULL DEFAULT 0,
      p10_conf REAL NOT NULL DEFAULT 0,
      min_conf REAL NOT NULL DEFAULT 0,
      low_conf_count INTEGER NOT NULL DEFAULT 0,
      preprocess_ms INTEGER NOT NULL DEFAULT 0,
      inference_ms INTEGER NOT NULL DEFAULT 0,
      pdf_size_bytes INTEGER NOT NULL DEFAULT 0,
      image_path TEXT NOT NULL,
      pdf_path TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS benchmark_runs (
      id TEXT PRIMARY KEY,
      engine_version TEXT NOT NULL,
      results_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `)

  // Crash recovery: purge orphaned tmp dirs and mark stale active jobs failed.
  try {
    for (const entry of readdirSync(paths.tmpDir)) {
      rmSync(path.join(paths.tmpDir, entry), { recursive: true, force: true })
    }
  } catch {
    // Ignore tmp sweep issues on startup
  }

  db.prepare(
    `UPDATE ocr_jobs
     SET status = 'failed', stage = 'failed', error_message = 'Interrupted by application restart'
     WHERE status IN ('queued', 'running')`,
  ).run()

  dbInstance = db
  return db
}

export function insertJob(job: OcrJobRecord): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO ocr_jobs (
      id, filename, mime_type, image_width, image_height, lang, psm, preprocess,
      status, stage, recognized_text, words_json, word_count, mean_conf, p10_conf,
      min_conf, low_conf_count, preprocess_ms, inference_ms, pdf_size_bytes,
      image_path, pdf_path, error_message, created_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?
    )`,
  ).run(
    job.id,
    job.filename,
    job.mimeType,
    job.imageWidth,
    job.imageHeight,
    job.lang,
    job.psm,
    job.preprocess,
    job.status,
    job.stage,
    job.recognizedText,
    JSON.stringify(job.words),
    job.wordCount,
    job.meanConf,
    job.p10Conf,
    job.minConf,
    job.lowConfCount,
    job.preprocessMs,
    job.inferenceMs,
    job.pdfSizeBytes,
    job.imagePath,
    job.pdfPath,
    job.errorMessage,
    job.createdAt,
  )
}

export function updateJobStage(id: string, status: JobStatus, stage: string): void {
  getDb()
    .prepare(`UPDATE ocr_jobs SET status = ?, stage = ? WHERE id = ?`)
    .run(status, stage, id)
}

export function updateJobCompleted(
  id: string,
  patch: {
    imageWidth: number
    imageHeight: number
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
    pdfPath: string
  },
): void {
  getDb()
    .prepare(
      `UPDATE ocr_jobs SET
        status = 'completed',
        stage = 'completed',
        image_width = ?,
        image_height = ?,
        recognized_text = ?,
        words_json = ?,
        word_count = ?,
        mean_conf = ?,
        p10_conf = ?,
        min_conf = ?,
        low_conf_count = ?,
        preprocess_ms = ?,
        inference_ms = ?,
        pdf_size_bytes = ?,
        pdf_path = ?,
        error_message = NULL
      WHERE id = ?`,
    )
    .run(
      patch.imageWidth,
      patch.imageHeight,
      patch.recognizedText,
      JSON.stringify(patch.words),
      patch.wordCount,
      patch.meanConf,
      patch.p10Conf,
      patch.minConf,
      patch.lowConfCount,
      patch.preprocessMs,
      patch.inferenceMs,
      patch.pdfSizeBytes,
      patch.pdfPath,
      id,
    )
}

export function updateJobFailed(id: string, errorMessage: string): void {
  getDb()
    .prepare(
      `UPDATE ocr_jobs SET status = 'failed', stage = 'failed', error_message = ? WHERE id = ?`,
    )
    .run(errorMessage, id)
}

function rowToJob(row: Record<string, unknown>): OcrJobRecord {
  let words: WordBox[] = []
  try {
    words = JSON.parse(String(row.words_json ?? '[]'))
  } catch {
    words = []
  }
  return {
    id: String(row.id),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    imageWidth: Number(row.image_width),
    imageHeight: Number(row.image_height),
    lang: String(row.lang) as OcrLang,
    psm: Number(row.psm),
    preprocess: String(row.preprocess) as PreprocessPreset,
    status: String(row.status) as JobStatus,
    stage: String(row.stage),
    recognizedText: String(row.recognized_text ?? ''),
    words,
    wordCount: Number(row.word_count ?? 0),
    meanConf: Number(row.mean_conf ?? 0),
    p10Conf: Number(row.p10_conf ?? 0),
    minConf: Number(row.min_conf ?? 0),
    lowConfCount: Number(row.low_conf_count ?? 0),
    preprocessMs: Number(row.preprocess_ms ?? 0),
    inferenceMs: Number(row.inference_ms ?? 0),
    pdfSizeBytes: Number(row.pdf_size_bytes ?? 0),
    imagePath: String(row.image_path),
    pdfPath: row.pdf_path ? String(row.pdf_path) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: String(row.created_at),
  }
}

export function getJobById(id: string): OcrJobRecord | null {
  const row = getDb().prepare(`SELECT * FROM ocr_jobs WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | null
  return row ? rowToJob(row) : null
}

export function listJobs(query = '', lang = ''): OcrJobSummary[] {
  const clauses: string[] = []
  const params: string[] = []
  if (query.trim()) {
    clauses.push(`(LOWER(filename) LIKE ? OR LOWER(recognized_text) LIKE ?)`)
    const like = `%${query.trim().toLowerCase()}%`
    params.push(like, like)
  }
  if (lang.trim()) {
    clauses.push(`lang = ?`)
    params.push(lang.trim())
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = getDb()
    .prepare(
      `SELECT id, filename, mime_type, image_width, image_height, lang, psm, preprocess,
              status, stage, word_count, mean_conf, inference_ms, pdf_size_bytes,
              substr(recognized_text, 1, 180) AS text_preview, error_message, created_at
       FROM ocr_jobs ${where}
       ORDER BY created_at DESC
       LIMIT 200`,
    )
    .all(...params) as Array<Record<string, unknown>>

  return rows.map((r) => ({
    id: String(r.id),
    filename: String(r.filename),
    mimeType: String(r.mime_type),
    imageWidth: Number(r.image_width),
    imageHeight: Number(r.image_height),
    lang: String(r.lang) as OcrLang,
    psm: Number(r.psm),
    preprocess: String(r.preprocess) as PreprocessPreset,
    status: String(r.status) as JobStatus,
    stage: String(r.stage),
    wordCount: Number(r.word_count ?? 0),
    meanConf: Number(r.mean_conf ?? 0),
    inferenceMs: Number(r.inference_ms ?? 0),
    pdfSizeBytes: Number(r.pdf_size_bytes ?? 0),
    textPreview: String(r.text_preview ?? ''),
    errorMessage: r.error_message ? String(r.error_message) : null,
    createdAt: String(r.created_at),
  }))
}

export function deleteJobById(id: string): OcrJobRecord | null {
  const existing = getJobById(id)
  if (!existing) return null
  getDb().prepare(`DELETE FROM ocr_jobs WHERE id = ?`).run(id)
  return existing
}

export function saveBenchmarkRun(record: BenchmarkRunRecord): void {
  getDb()
    .prepare(
      `INSERT INTO benchmark_runs (id, engine_version, results_json, created_at) VALUES (?, ?, ?, ?)`,
    )
    .run(record.id, record.engineVersion, record.resultsJson, record.createdAt)
}

export function getLatestBenchmarkRun(): BenchmarkRunRecord | null {
  const row = getDb()
    .prepare(`SELECT * FROM benchmark_runs ORDER BY created_at DESC LIMIT 1`)
    .get() as Record<string, unknown> | null
  if (!row) return null
  return {
    id: String(row.id),
    engineVersion: String(row.engine_version),
    resultsJson: String(row.results_json),
    createdAt: String(row.created_at),
  }
}
