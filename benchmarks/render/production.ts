import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import type { Frame } from '../../shared/types.ts'
import { renderFramePdfPage } from '../../server/pdfExport.ts'
import { getBrowser, renderFrame } from '../../server/screenshot.ts'

/**
 * Renders the DIA-64 fixtures through the production Node renderer so the
 * prototypes can be compared with what ships today. Output goes to the
 * directory given as the first argument, as production-<op>.bin.
 */

const out = process.argv[2] ?? '/tmp/dia64-production'
const fixtures = path.join(import.meta.dirname, 'fixtures')
const read = (name: string) => fs.readFileSync(path.join(fixtures, name), 'utf8')

function frameOf(id: string, html: string, width: number, height: number): Frame {
  const now = 1_700_000_000_000
  return {
    id,
    canvasId: 'bench',
    name: id,
    x: 0,
    y: 0,
    width,
    height,
    html,
    createdAt: now,
    updatedAt: now,
    updatedBy: 'bench',
  }
}

const card = frameOf('card', read('card.html'), 640, 400)
const poster = frameOf('poster', read('poster.html'), 1280, 800)

fs.mkdirSync(out, { recursive: true })
const outputs: Record<string, Uint8Array> = {
  thumbnail_jpeg: await renderFrame(card, 1, { type: 'jpeg', quality: 90, settleEarly: true }),
  screenshot_png: await renderFrame(poster, 1, { type: 'png' }),
  image_png_2x: await renderFrame(poster, 2, { type: 'png' }),
  pdf: await renderFramePdfPage(poster),
}
for (const [op, bytes] of Object.entries(outputs)) {
  fs.writeFileSync(path.join(out, `production-${op}.bin`), bytes)
}
await (await getBrowser()).close()
