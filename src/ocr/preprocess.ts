import { Jimp } from 'jimp'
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

function parseWebpDimensions(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.length < 30) return null
  const fourcc = String.fromCharCode(buf[12], buf[13], buf[14], buf[15])
  if (fourcc === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = (buf[26] | (buf[27] << 8)) & 0x3fff
    const height = (buf[28] | (buf[29] << 8)) & 0x3fff
    return { width, height }
  }
  if (fourcc === 'VP8L' && buf[20] === 0x2f) {
    const bits = buf[21] | (buf[22] << 8) | (buf[23] << 16) | (buf[24] << 24)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >>> 14) & 0x3fff) + 1
    return { width, height }
  }
  if (fourcc === 'VP8X') {
    const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1
    const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1
    return { width, height }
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

  let width = 0
  let height = 0

  if (magic.mimeType === 'image/webp') {
    const dims = parseWebpDimensions(buf)
    if (!dims) {
      throw new ImageValidationError('Corrupt or unreadable WebP header.', 'INVALID_IMAGE', 422)
    }
    width = dims.width
    height = dims.height
  } else {
    try {
      const img = await Jimp.fromBuffer(Buffer.from(buf))
      width = img.width
      height = img.height
    } catch {
      throw new ImageValidationError('Corrupt or unreadable image payload.', 'INVALID_IMAGE', 422)
    }
  }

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
 * Applies the selected pure-JS CV preprocessing preset and writes the image
 * consumed by Tesseract. Mode 'none' preserves raw input bytes for 100% parity.
 */
export async function prepareInferenceImage(
  sourceBuffer: Uint8Array,
  outputPath: string,
  preset: PreprocessPreset,
  srcWidth: number,
): Promise<{ preprocessMs: number; width: number; height: number }> {
  const started = performance.now()
  const magic = sniffImageMagic(sourceBuffer)

  if (preset === 'none' || magic?.mimeType === 'image/webp') {
    await Bun.write(outputPath, sourceBuffer)
    let width = srcWidth
    let height = 0
    if (magic?.mimeType === 'image/webp') {
      const dims = parseWebpDimensions(sourceBuffer)
      if (dims) {
        width = dims.width
        height = dims.height
      }
    } else {
      const img = await Jimp.fromBuffer(Buffer.from(sourceBuffer))
      width = img.width
      height = img.height
    }
    return {
      preprocessMs: Math.round(performance.now() - started),
      width,
      height,
    }
  }

  const img = await Jimp.fromBuffer(Buffer.from(sourceBuffer))

  if (preset === 'clean') {
    img.greyscale().normalize()
  } else if (preset === 'binarize') {
    img.greyscale().normalize().threshold({ max: 145 })
  } else if (preset === 'upscale') {
    const targetWidth = Math.min(6000, Math.max(img.width, img.width * 2))
    img.resize({ w: targetWidth }).greyscale().normalize()
  }

  const pngBuffer = await img.getBuffer('image/png')
  await Bun.write(outputPath, pngBuffer)

  return {
    preprocessMs: Math.round(performance.now() - started),
    width: img.width,
    height: img.height,
  }
}
