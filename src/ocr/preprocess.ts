import sharp from 'sharp'
import type { PreprocessPreset } from '../db/sqlite'

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024
export const MAX_IMAGE_DIM = 8000

export class ImageValidationError extends Error {
  readonly code: string
  readonly status: number

  constructor(message: string, code = 'INVALID_IMAGE', status = 422) {
    super(message)
    this.code = code
    this.status = status
  }
}

export interface ValidatedImageInfo {
  mimeType: string
  ext: string
  width: number
  height: number
}

function sniffImageMagic(buf: Uint8Array): { mimeType: string; ext: string } | null {
  if (buf.length < 12) return null

  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: 'image/png', ext: 'png' }
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' }
  }
  // WebP (RIFF....WEBP)
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' }
  }
  // TIFF (II* or MM*)
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return { mimeType: 'image/tiff', ext: 'tiff' }
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mimeType: 'image/bmp', ext: 'bmp' }
  }
  return null
}

export async function validateImageBuffer(buf: Uint8Array): Promise<ValidatedImageInfo> {
  if (buf.byteLength === 0) {
    throw new ImageValidationError('Uploaded file is empty.', 'EMPTY_IMAGE', 422)
  }
  if (buf.byteLength > MAX_IMAGE_BYTES) {
    throw new ImageValidationError('Image exceeds 25 MiB limit.', 'IMAGE_TOO_LARGE', 413)
  }

  const magic = sniffImageMagic(buf)
  if (!magic) {
    throw new ImageValidationError(
      'Unsupported file signature. Upload a valid PNG, JPEG, TIFF, WebP, or BMP image.',
      'INVALID_IMAGE',
      422,
    )
  }

  let meta: sharp.Metadata
  try {
    meta = await sharp(buf).metadata()
  } catch {
    throw new ImageValidationError('Corrupt or unreadable image payload.', 'INVALID_IMAGE', 422)
  }

  const width = meta.width ?? 0
  const height = meta.height ?? 0
  if (width <= 0 || height <= 0) {
    throw new ImageValidationError('Image has invalid dimensions.', 'INVALID_IMAGE', 422)
  }
  if (width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM) {
    throw new ImageValidationError(
      `Image dimensions (${width}x${height}) exceed ${MAX_IMAGE_DIM}px limit.`,
      'DIMENSIONS_TOO_LARGE',
      422,
    )
  }

  return {
    mimeType: magic.mimeType,
    ext: magic.ext,
    width,
    height,
  }
}

/**
 * Applies the selected CV preprocessing preset and writes the image consumed by Tesseract.
 * Mode 'none' preserves raw input bytes for 100% upstream CLI parity.
 */
export async function prepareInferenceImage(
  sourceBuffer: Uint8Array,
  outputPath: string,
  preset: PreprocessPreset,
  srcWidth: number,
): Promise<{ preprocessMs: number; width: number; height: number }> {
  const started = performance.now()

  if (preset === 'none') {
    await Bun.write(outputPath, sourceBuffer)
    const meta = await sharp(sourceBuffer).metadata()
    return {
      preprocessMs: Math.round(performance.now() - started),
      width: meta.width ?? srcWidth,
      height: meta.height ?? 0,
    }
  }

  let pipeline = sharp(sourceBuffer).rotate()
  if (preset === 'clean') {
    pipeline = pipeline.grayscale().normalize()
  } else if (preset === 'binarize') {
    pipeline = pipeline.grayscale().normalize().threshold(145)
  } else if (preset === 'upscale') {
    const targetWidth = Math.min(6000, Math.max(srcWidth, srcWidth * 2))
    pipeline = pipeline
      .resize({ width: targetWidth, kernel: sharp.kernel.lanczos3 })
      .grayscale()
      .normalize()
      .sharpen({ sigma: 1.0 })
  }

  const outInfo = await pipeline.png().toFile(outputPath)
  return {
    preprocessMs: Math.round(performance.now() - started),
    width: outInfo.width,
    height: outInfo.height,
  }
}
