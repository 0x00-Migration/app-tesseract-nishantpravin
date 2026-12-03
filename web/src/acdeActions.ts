export interface AcdeActionBridge {
  onSelectJob: (jobId: string) => void
  onJobsChanged: () => void
}

interface ActionCallContext {
  signal: AbortSignal
  progress(done: number, text?: string): void
}

type ActionResultPayload =
  | { readonly ok: true; readonly output?: unknown }
  | { readonly error: { readonly code: string; readonly message: string } }

interface ActionsRegistry {
  handle<A>(
    name: string,
    handler: (args: A, call: ActionCallContext) => ActionResultPayload | Promise<ActionResultPayload>,
  ): () => boolean
}

/**
 * Registers Manager AI callable handlers via `acde:actions` when running inside
 * Dopame OS. Fails silently when previewed in a standalone browser without acde.
 */
export async function registerAcdeActions(bridge: AcdeActionBridge): Promise<() => void> {
  try {
    const mod = (await import('acde:actions')) as unknown as {
      actions?: ActionsRegistry
      default?: ActionsRegistry
    }
    const actions = mod.actions ?? mod.default
    if (!actions || typeof actions.handle !== 'function') return () => {}

    const unsubs: Array<() => boolean> = []

    unsubs.push(
      actions.handle<{
        fixtureId?: string
        sourceJobId?: string
        lang?: string
        psm?: number
        preprocess?: string
      }>('ocr_image', async (args, call) => {
        call.progress(0.1, 'Submitting OCR request')
        const res = await fetch('/api/ocr', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fixtureId: args.fixtureId || 'en_clean',
            sourceJobId: args.sourceJobId,
            lang: args.lang || 'eng',
            psm: args.psm ?? 3,
            preprocess: args.preprocess || 'none',
            await: true,
          }),
          signal: call.signal,
        })
        const data = await res.json()
        if (!res.ok || !data.job) {
          return {
            error: {
              code: data.code || 'OCR_FAILED',
              message: data.error || 'OCR request failed',
            },
          }
        }
        bridge.onSelectJob(data.job.id)
        bridge.onJobsChanged()
        call.progress(1, 'OCR completed')
        return {
          ok: true,
          output: {
            jobId: data.job.id,
            status: data.job.status,
            lang: data.job.lang,
            psm: data.job.psm,
            preprocess: data.job.preprocess,
            wordCount: data.job.wordCount,
            meanConf: data.job.meanConf,
            inferenceMs: data.job.inferenceMs,
            text: data.job.recognizedText,
          },
        }
      }),
    )

    unsubs.push(
      actions.handle<{ jobId: string }>('export_searchable_pdf', async (args, call) => {
        if (!args.jobId) {
          return { error: { code: 'INVALID_ARGS', message: 'jobId is required' } }
        }
        const res = await fetch(`/api/jobs/${encodeURIComponent(args.jobId)}`, {
          signal: call.signal,
        })
        const data = await res.json()
        if (!res.ok || !data.job) {
          return { error: { code: 'NOT_FOUND', message: 'OCR job not found' } }
        }
        return {
          ok: true,
          output: {
            jobId: data.job.id,
            pdfUrl: `/api/jobs/${encodeURIComponent(data.job.id)}/pdf`,
            pdfSizeBytes: data.job.pdfSizeBytes,
          },
        }
      }),
    )

    unsubs.push(
      actions.handle<{ query?: string; lang?: string }>('list_ocr_jobs', async (args, call) => {
        const params = new URLSearchParams()
        if (args.query) params.set('q', args.query)
        if (args.lang) params.set('lang', args.lang)
        const qs = params.toString()
        const res = await fetch(`/api/jobs${qs ? `?${qs}` : ''}`, { signal: call.signal })
        const data = await res.json()
        return { ok: true, output: { jobs: data.jobs || [] } }
      }),
    )

    return () => {
      for (const fn of unsubs) {
        try {
          fn()
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  } catch {
    // Outside Dopame runtime (standard browser preview)
    return () => {}
  }
}
