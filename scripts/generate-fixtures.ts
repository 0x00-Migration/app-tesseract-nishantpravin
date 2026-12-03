import { mkdirSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

const ROOT = path.resolve(import.meta.dir, '..')
const IMG_DIR = path.join(ROOT, 'fixtures', 'images')
const GT_DIR = path.join(ROOT, 'fixtures', 'ground_truth')

mkdirSync(IMG_DIR, { recursive: true })
mkdirSync(GT_DIR, { recursive: true })

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

async function renderTextImage(opts: {
  outPath: string
  width: number
  height: number
  lines: string[]
  fontSize: number
  fontFamily: string
  bg?: string
  fg?: string
  blurSigma?: number
}) {
  const bg = opts.bg ?? '#ffffff'
  const fg = opts.fg ?? '#111111'
  const lineHeight = Math.round(opts.fontSize * 1.65)
  const startY = 70

  const tspans = opts.lines
    .map(
      (line, idx) =>
        `<text x="56" y="${startY + idx * lineHeight}" font-family="${opts.fontFamily}" font-size="${opts.fontSize}" fill="${fg}">${escapeXml(line)}</text>`,
    )
    .join('\n')

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${opts.width}" height="${opts.height}">
    <rect width="100%" height="100%" fill="${bg}"/>
    ${tspans}
  </svg>`

  let pipeline = sharp(Buffer.from(svg))
  if (opts.blurSigma && opts.blurSigma > 0) {
    pipeline = pipeline.blur(opts.blurSigma)
  }
  await pipeline.png().toFile(opts.outPath)
}

async function main() {
  const enLines = [
    'Tesseract OCR LSTM Model Validation Report',
    'Dopame OS executes CPU inference completely offline.',
    'All persistent records and searchable PDFs survive restart.',
    'Accuracy benchmark target: under 2.0 percent error rate.',
  ]
  await renderTextImage({
    outPath: path.join(IMG_DIR, 'en_clean.png'),
    width: 1200,
    height: 420,
    lines: enLines,
    fontSize: 34,
    fontFamily: 'Arial, Segoe UI, Liberation Sans, sans-serif',
  })
  await Bun.write(path.join(GT_DIR, 'en_clean.txt'), enLines.join('\n') + '\n')

  const enNoisyLines = [
    'Low contrast document scan sample 2026',
    'Preprocessing sharpens faded receipt text.',
    'Invoice Total: 148.50 USD Verified',
  ]
  await renderTextImage({
    outPath: path.join(IMG_DIR, 'en_noisy.png'),
    width: 820,
    height: 260,
    lines: enNoisyLines,
    fontSize: 22,
    fontFamily: 'Arial, Segoe UI, Liberation Sans, sans-serif',
    bg: '#b9bec7',
    fg: '#707782',
    blurSigma: 0.7,
  })
  await Bun.write(path.join(GT_DIR, 'en_noisy.txt'), enNoisyLines.join('\n') + '\n')

  const zhLines = [
    '开源文字识别系统离线测试文档',
    '支持英文与简体中文混合识别与可搜索导出',
    '深度学习长短期记忆网络模型运行稳定',
  ]
  await renderTextImage({
    outPath: path.join(IMG_DIR, 'zh_clean.png'),
    width: 1200,
    height: 360,
    lines: zhLines,
    fontSize: 40,
    fontFamily: 'Microsoft YaHei, SimHei, Noto Sans CJK SC, sans-serif',
  })
  await Bun.write(path.join(GT_DIR, 'zh_clean.txt'), zhLines.join('\n') + '\n')

  const mixedLines = [
    'Dopame OS 离线识别测试 Tesseract 5.5.5',
    'Model: tessdata_fast LSTM CPU Inference',
    '输出格式包含纯文本与可搜索 PDF 文档',
  ]
  await renderTextImage({
    outPath: path.join(IMG_DIR, 'en_zh_mixed.png'),
    width: 1200,
    height: 360,
    lines: mixedLines,
    fontSize: 36,
    fontFamily: 'Microsoft YaHei, Arial, Noto Sans CJK SC, sans-serif',
  })
  await Bun.write(path.join(GT_DIR, 'en_zh_mixed.txt'), mixedLines.join('\n') + '\n')

  const blankSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="240">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#e2e8f0"/>
        <stop offset="100%" stop-color="#cbd5e1"/>
      </linearGradient>
    </defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
  </svg>`
  await sharp(Buffer.from(blankSvg)).png().toFile(path.join(IMG_DIR, 'blank_noise.png'))
  await Bun.write(path.join(GT_DIR, 'blank_noise.txt'), '')

  console.log('Generated all 5 validation fixtures in fixtures/images/ and fixtures/ground_truth/')
}

await main()
