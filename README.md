# Tesseract OCR for Dopame OS

An offline Computer Vision & Deep Learning OCR application powered by **Tesseract 5 LSTM** (`tesseract-ocr/tesseract`) and **Leptonica**, packaged for Dopame OS with a Bun backend, pure-JS `jimp` CV preprocessing, `bun:sqlite` persistence, and an accessible semantic React UI.

## Upstream

- **Repository:** `https://github.com/tesseract-ocr/tesseract`
- **Pinned Version:** `5.5.5` (`upstream/` git submodule at tag `5.5.5`)
- **Licence:** Apache License 2.0 (`LICENSE`; see `THIRD_PARTY_NOTICES.md` for `tessdata_fast` Apache-2.0 and Leptonica BSD-2-Clause notices)

## Changes

- Added `src/` Bun backend (`src/server.ts`, `src/ocr/`, `src/db/sqlite.ts`, `src/config/paths.ts`) wrapping native `tesseract` (`--oem 1`) with concurrency control, timeout supervision, pure-JS `jimp` image validation/CV preprocessing (plus WebP header dimension parser), SSE progress streaming, and `bun:sqlite` persistence in `$ACDE_APP_DATA`.
- Added `web/` accessible semantic React + Vite SPA (`dist/web/`) supporting EN/ZH OCR, TSV word bounding-box & confidence overlay, persistent searchable job history, deterministic accuracy/latency benchmarking, and `acde:actions` handlers (`web/src/acdeActions.ts`).
- Added `tessdata/` containing Apache-2.0 `tessdata_fast` LSTM weights (`eng.traineddata`, `chi_sim.traineddata`), `pdf.ttf`, and `configs/{pdf,tsv,hocr,txt}` + `LICENSE`.
- Added `scripts/build-tesseract-linux.sh` and `.github/workflows/build-linux-tesseract.yml` to build self-contained Linux x86_64 `tesseract` 5.5.5 into `vendor/linux-x86_64/` (`$ORIGIN/../lib` rpath).
- Added `fixtures/` deterministic offline test images & ground-truth texts (`scripts/generate-fixtures.ts`) and automated ML validation (`scripts/validate-ml.ts`).
- Updated `.github/workflows/check.yml` with `submodules: recursive`, `ACDEV_VERSION: 1.2.3`, and `bun run build:web` prior to `acdev check --platform linux` and `acdev build`.

## Services

- **Shipped (Local Native Subprocess):** `tesseract` v5.5.5 (`vendor/linux-x86_64/bin/tesseract` on Linux with `LD_LIBRARY_PATH` pointing to `vendor/linux-x86_64/lib/` and `TESSDATA_PREFIX` pointing to `tessdata/`). Invoked directly by `src/server.ts` per OCR job; no background TCP port or external daemon required.
- **Installed on site:** None. Runs 100% offline.

## Checking the Core Features

1. **English OCR (`eng`):** Open the app, upload an English image (or click `en_clean.png (eng)` under *Quick Sample Fixtures*), ensure Language is `English (eng)`, click **Run OCR**, and verify recognized English text and confidence metrics appear.
2. **Switch to Simplified Chinese (`chi_sim`):** Change **Recognition Language** to `Chinese Simplified (chi_sim)`, upload a Chinese image (or click `zh_clean.png (chi_sim)`), run OCR, and verify accurate Simplified Chinese characters are output.
3. **Copy Result:** Click **Copy Text** in the OCR Result header; verify `"Copied recognized text to clipboard."` appears in the status banner and pasting elsewhere yields the exact recognized text.
4. **Export Searchable PDF:** Click **Export Searchable PDF**; verify the downloaded `.pdf` opens cleanly and its text layer is selectable and searchable.
5. **Persistence Across Restart:** Quit the app completely, relaunch it, open **Job History**, and confirm previous OCR jobs, recognized text, and PDF downloads remain intact under `$ACDE_APP_DATA`.

## New Features

1. **CV Image Preprocessing Pipeline (`jimp`):** Select `none`, `clean` (grayscale + normalize), `binarize` (grayscale + normalize + threshold 145), or `upscale` (2× resize capped at 6000 px + grayscale + normalize) in the workspace before running OCR (`POST /api/ocr`).
2. **Interactive TSV Word Bounding-Box & Confidence Overlay:** Open the **Word Overlay & Confidence** tab after any OCR job to inspect per-word bounding boxes color-coded by LSTM CTC confidence (`≥ 85%` green, `60–84%` amber, `< 60%` red).
3. **Batch Queue & Persistent Full-Text Job History:** Upload multiple images in one batch with live SSE stage updates (`POST /api/ocr`, `GET /api/ocr/:id/stream`) and search saved jobs by recognized text or language in **Job History** (`GET /api/jobs?q=...`).
4. **In-App Deterministic Accuracy (CER/WER) & Latency Benchmark Suite:** Open **Validation & Benchmark** and click **Run Validation Benchmark** (`POST /api/benchmark`) to execute all bundled fixtures and preprocessing presets on the live engine and view measured CER, WER, confidence, and latency.

## Manager AI

- **Operable (`+10`):** Native `<button>`, `<select>`, `<input>`, `<label>`, `<textarea>`, `role="status"` live updates, and accessible in-page `<dialog>` confirmation modals (zero `confirm()`/`prompt()`).
- **Callable (`+15`):** Declares `ocr_image`, `export_searchable_pdf`, and `list_ocr_jobs` in `acde.config.jsonc` and registers handlers via `acde:actions` in `web/src/acdeActions.ts`.

## Known Limitations

- Designed for CPU-only offline inference; maximum input image size is 25 MiB and 8000×8000 px, with up to 2 concurrent OCR subprocesses and a 60-second per-job timeout.
- Supports `eng`, `chi_sim`, and `chi_sim+eng` out of the box using `tessdata_fast` LSTM weights.

## Linux x86_64 Validation Results (Run `47049415716`, `ubuntu-24.04`)

Verified on `tesseract 5.5.5` (`--oem 1 --psm 3 --dpi 300`, `OMP_THREAD_LIMIT=2`):

| Fixture | Language | Preset | CER | WER | Mean Conf | Latency | Output Check |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `en_clean` | `eng` | `none` | `0.00%` | `0.00%` | `95.97%` | `191 ms` (warm p50 `190 ms`) | Exact CLI parity; `%PDF-` (`51,184 B`) |
| `en_noisy` | `eng` | `clean` | `0.00%` | `0.00%` | `96.74%` | `180 ms` (`51 ms` prep + `129 ms` infer) | Valid `%PDF-` |
| `zh_clean` | `chi_sim` | `none` | `0.00%` | `0.00%` | `94.68%` | `214 ms` | Valid `%PDF-` |
| `en_zh_mixed` | `chi_sim+eng` | `none` | `0.00%` | `0.00%` | `93.76%` | `327 ms` | Valid `%PDF-` |
| `blank_noise` | `eng` | `none` | `0.00%` | `0.00%` | — | `84 ms` | `0` words, HTTP `200`, valid `%PDF-` |

- Corrupt non-image uploads return HTTP `422 INVALID_IMAGE`; jobs persist across backend restart (`bun:sqlite` in `ACDE_APP_DATA`); Bun backend process RSS observed at `87.6 MiB`.
- CI `Check and build` Run `47054643242` (`ubuntu-24.04`, commit `6a547ae`) verified `acdev 1.2.3` `acdev check --platform linux`, `acdev build` (`69.67 MB` `.acde/` bundle), direct `.acde/backend/src/server.js` smoke tests (EN, ZH, noisy `clean`, PDF `%PDF-`) with zero system `tesseract`, and offline `scripts/validate-ml.ts`.

## AI Tools Used

- Built with assistance from Antigravity for, Dopame OS packaging, TypeScript/React implementation, and validation tooling.
