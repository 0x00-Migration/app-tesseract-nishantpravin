import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { computeCer, computeWer } from '../src/ocr/metrics'
import { runTesseractCli } from '../src/ocr/runner'
import { createAppServer } from '../src/server'

const ROOT = path.resolve(import.meta.dir, '..')

async function main() {
  const tempData = mkdtempSync(path.join(os.tmpdir(), 'tesseract-acde-val-'))
  process.env.ACDE_APP_DATA = tempData

  const server = createAppServer(0)
  const baseUrl = `http://127.0.0.1:${server.port}`

  try {
    const health = await (await fetch(`${baseUrl}/api/health`)).json()
    console.log('=== HEALTH ===')
    console.log(JSON.stringify(health, null, 2))
    if (!health.ok) {
      throw new Error('Tesseract engine health check failed')
    }

    // 1. Run deterministic benchmark via live HTTP API
    console.log('\n=== RUNNING BENCHMARK & ACCURACY VALIDATION ===')
    const benchRes = await fetch(`${baseUrl}/api/benchmark`, { method: 'POST' })
    const benchJson = await benchRes.json()
    console.log(JSON.stringify(benchJson, null, 2))

    // 2. CLI Parity Test on en_clean (preprocess=none)
    const cliWork = mkdtempSync(path.join(os.tmpdir(), 'tesseract-cli-parity-'))
    let parityMatch = false
    try {
      const cliOut = await runTesseractCli({
        inputImagePath: path.join(ROOT, 'fixtures', 'images', 'en_clean.png'),
        workDir: cliWork,
        lang: 'eng',
        psm: 3,
      })
      const apiPost = await (
        await fetch(`${baseUrl}/api/ocr`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fixtureId: 'en_clean', lang: 'eng', psm: 3, preprocess: 'none', await: true }),
        })
      ).json()

      const apiText = apiPost.job.recognizedText
      const parityCer = computeCer(cliOut.text, apiText)
      parityMatch = cliOut.text === apiText && parityCer === 0

      // Check PDF download endpoint
      const pdfResp = await fetch(`${baseUrl}/api/jobs/${apiPost.jobId}/pdf`)
      const pdfBuf = new Uint8Array(await pdfResp.arrayBuffer())
      const pdfHeader = new TextDecoder().decode(pdfBuf.slice(0, 5))
      const pdfPath = path.join(cliWork, 'en_clean.pdf')
      await Bun.write(pdfPath, pdfBuf)

      const gtEn = readFileSync(path.join(ROOT, 'fixtures', 'ground_truth', 'en_clean.txt'), 'utf8').trim()
      const pdftotextBin = Bun.which('pdftotext')
      let pdfTextVerified = false
      let pdfTextExactMatch: boolean | null = null
      let pdfTextCer: number | null = null
      if (pdftotextBin) {
        const proc = Bun.spawnSync([pdftotextBin, pdfPath, '-'])
        pdfTextVerified = true
        if (proc.exitCode === 0) {
          const pdfText = new TextDecoder().decode(proc.stdout)
          const normGt = gtEn.replace(/\s+/g, ' ').trim()
          const normPdf = pdfText.replace(/\s+/g, ' ').trim()
          pdfTextCer = computeCer(normGt, normPdf)
          pdfTextExactMatch = pdfTextCer === 0
        } else {
          pdfTextExactMatch = false
          pdfTextCer = 1
        }
      }

      // Corrupt image error test
      const badForm = new FormData()
      badForm.append('file', new File(['not an image'], 'bad.png', { type: 'image/png' }))
      const badResp = await fetch(`${baseUrl}/api/ocr`, { method: 'POST', body: badForm })
      const badJson = await badResp.json()

      // Cold vs warm latency (5 warm runs on en_clean)
      const warmTimes: number[] = []
      for (let i = 0; i < 5; i++) {
        const r = await (
          await fetch(`${baseUrl}/api/ocr`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fixtureId: 'en_clean', lang: 'eng', psm: 3, preprocess: 'none', await: true }),
          })
        ).json()
        warmTimes.push(r.job.inferenceMs)
      }
      warmTimes.sort((a, b) => a - b)

      // Persistence check after stopping and restarting server
      const jobIdSaved = apiPost.jobId
      server.stop(true)
      const server2 = createAppServer(0)
      const baseUrl2 = `http://127.0.0.1:${server2.port}`
      const jobsAfterRestart = await (await fetch(`${baseUrl2}/api/jobs`)).json()
      const foundAfterRestart = jobsAfterRestart.jobs.some((j: { id: string }) => j.id === jobIdSaved)
      server2.stop(true)

      const summary = {
        cliParityExactMatch: parityMatch,
        cliParityCer: parityCer,
        enCleanCer: computeCer(gtEn, apiText),
        enCleanWer: computeWer(gtEn, apiText),
        pdfStatus: pdfResp.status,
        pdfHeader,
        pdfBytes: pdfBuf.byteLength,
        pdfTextVerified,
        pdfTextExactMatch,
        pdfTextCer,
        corruptImageStatus: badResp.status,
        corruptImageCode: badJson.code,
        warmLatenciesMs: warmTimes,
        warmP50Ms: warmTimes[Math.floor(warmTimes.length / 2)],
        warmMaxMs: warmTimes[warmTimes.length - 1],
        persistedAfterRestart: foundAfterRestart,
        processRssMiB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      }

      console.log('\n=== SUMMARY ===')
      console.log(JSON.stringify(summary, null, 2))

      const outFile = process.env.VALIDATION_OUT
      if (outFile) {
        mkdirSync(path.dirname(outFile), { recursive: true })
        await Bun.write(
          outFile,
          JSON.stringify({ health, benchmark: benchJson.run, summary }, null, 2),
        )
      }

      if (
        !parityMatch ||
        pdfHeader !== '%PDF-' ||
        (pdfTextVerified && !pdfTextExactMatch) ||
        badResp.status !== 422 ||
        !foundAfterRestart
      ) {
        process.exitCode = 1
      }
    } finally {
      rmSync(cliWork, { recursive: true, force: true })
    }
  } finally {
    try {
      server.stop(true)
    } catch {
      // Already stopped
    }
    rmSync(tempData, { recursive: true, force: true })
  }
}

await main()
