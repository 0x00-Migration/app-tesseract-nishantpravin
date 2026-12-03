import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

export interface AppPaths {
  bundleRoot: string
  webDistDir: string
  tessdataDir: string
  vendorLinuxDir: string
  fixturesDir: string
  dataRoot: string
  dbDir: string
  dbFile: string
  uploadsDir: string
  outputsDir: string
  tmpDir: string
}

function resolveBundleRoot(): string {
  const candidates = [
    path.resolve(import.meta.dir, '..'),
    path.resolve(import.meta.dir, '../..'),
    import.meta.dir,
    process.cwd(),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'tessdata', 'eng.traineddata'))) {
      return dir
    }
  }
  return path.resolve(import.meta.dir, '..')
}

let cachedPaths: AppPaths | null = null

/**
 * Resolves read-only bundled asset paths (relative to import.meta.dir) and
 * writable persistent storage paths under ACDE_APP_DATA, creating writable
 * directories synchronously before serving requests.
 */
export function getAppPaths(): AppPaths {
  if (cachedPaths) return cachedPaths

  const bundleRoot = resolveBundleRoot()
  const dataRoot = path.resolve(process.env.ACDE_APP_DATA || process.cwd())

  const dbDir = path.join(dataRoot, 'db')
  const uploadsDir = path.join(dataRoot, 'uploads')
  const outputsDir = path.join(dataRoot, 'outputs')
  const tmpDir = path.join(dataRoot, 'tmp')

  for (const dir of [dataRoot, dbDir, uploadsDir, outputsDir, tmpDir]) {
    mkdirSync(dir, { recursive: true })
  }

  cachedPaths = {
    bundleRoot,
    webDistDir: path.join(bundleRoot, 'dist', 'web'),
    tessdataDir: path.join(bundleRoot, 'tessdata'),
    vendorLinuxDir: path.join(bundleRoot, 'vendor', 'linux-x86_64'),
    fixturesDir: path.join(bundleRoot, 'fixtures'),
    dataRoot,
    dbDir,
    dbFile: path.join(dbDir, 'tesseract.sqlite'),
    uploadsDir,
    outputsDir,
    tmpDir,
  }
  return cachedPaths
}
