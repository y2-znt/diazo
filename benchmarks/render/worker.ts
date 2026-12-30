import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import puppeteer, { type Page } from 'puppeteer-core'
import type { Frame } from '../../shared/types.ts'
import { guardPublicPageRequests } from '../../server/publicUrl.ts'
import { settleFonts } from '../../server/renderFonts.ts'
import { createRenderer, type PageOptions } from '../../server/renderBrowser.ts'

/**
 * Small render worker prototype for the DIA-64 measurement: it drives one
 * headless Chromium through puppeteer-core and reuses the server's request
 * guard, font wait and browser lifecycle without loading the rest of the
 * server. It is called over loopback HTTP, the way a Rust server would call
 * a sidecar process.
 */

const args = process.argv.slice(2)
const fixturesArg = args.indexOf('--fixtures')
const fixtures = fixturesArg >= 0 ? args[fixturesArg + 1]! : path.join(import.meta.dirname, 'fixtures')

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
const motion = read('motion.html')
const MOTION_FRAMES = 24
const MOTION_FPS = 24
const FONT_ORIGINS = new Set(['https://fonts.googleapis.com', 'https://fonts.gstatic.com'])
const RENDER_TIMEOUT_MS = 45_000

const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]

function findBrowser(): string {
  const found = CHROME_PATHS.find((candidate) => fs.existsSync(candidate))
  if (!found) throw new Error('No Chrome/Chromium found')
  return found
}

const renderer = createRenderer({
  launch: () =>
    puppeteer.launch({
      executablePath: findBrowser(),
      headless: true,
      timeout: 30_000,
      protocolTimeout: 60_000,
      args: [
        '--no-first-run',
        '--disable-extensions',
        '--disable-quic',
        '--disable-webrtc-multiple-routes',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--hide-scrollbars',
      ],
    }),
})

const SETTLE_MS = 120
const MOVING_RE =
  /<(?:script|iframe|frame|object|embed|animate\w*|set|template)\b|[\s"'/]on\w+\s*=|\.(?:svg|gif)\b|image\/(?:svg|gif)/i
const PAINTED_EXPR = `(async () => {
  await Promise.all([...document.images].map((img) => img.decode().catch(() => {})))
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  return (
    document.fonts.status === 'loaded' &&
    !document.getAnimations().length &&
    [...document.images].every((img) => img.complete)
  )
})()`

async function settle(page: Page, early: boolean): Promise<void> {
  const pause = new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS))
  if (!early) return pause
  const painted = page.evaluate(PAINTED_EXPR).then(
    (still) => (still === true ? undefined : pause),
    () => pause,
  )
  await Promise.race([pause, painted])
}

async function loadFrameInto(page: Page, frame: Frame, settleEarly = false): Promise<void> {
  await guardPublicPageRequests(page, { allowUrl: (url) => FONT_ORIGINS.has(url.origin) })
  await page.setViewport({
    width: Math.max(1, Math.round(frame.width)),
    height: Math.max(1, Math.min(Math.round(frame.height), 4000)),
    deviceScaleFactor: 1,
  })
  const html = frame.html || '<!doctype html><html><body></body></html>'
  try {
    await page.setContent(html, { waitUntil: 'load', timeout: 8000 })
  } catch {
    /* slow external resources: inspect whatever has rendered */
  }
  await settleFonts(page.mainFrame())
  await settle(page, settleEarly && !MOVING_RE.test(html))
}

interface ScreenshotOptions extends PageOptions {
  type?: 'png' | 'jpeg'
  quality?: number
  settleEarly?: boolean
}

function renderFrameFrame(frame: Frame, scale: number, opts: ScreenshotOptions = {}): Promise<Buffer> {
  return renderer.withPage(
    'rendering the frame',
    RENDER_TIMEOUT_MS,
    async (page) => {
      const { width, height } = frame
      await loadFrameInto(page, frame, opts.settleEarly)
      await page.setViewport({ width: Math.round(width), height: Math.round(height), deviceScaleFactor: scale })
      await settleFonts(page.mainFrame())
      const type = opts.type ?? 'png'
      const buf = await page.screenshot({
        type,
        ...(type === 'jpeg' ? { quality: opts.quality ?? 90 } : {}),
      })
      return Buffer.from(buf)
    },
    { priority: opts.priority },
  )
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}

function printShell(frame: Frame): string {
  const width = Math.max(1, Math.round(frame.width))
  const height = Math.max(1, Math.round(frame.height))
  return (
    '<!doctype html><html><head><style>html,body{margin:0;overflow:hidden}' +
    `iframe{display:block;border:0;width:${width}px;height:${height}px}</style></head>` +
    `<body><iframe srcdoc="${escapeAttribute(frame.html)}"></iframe></body></html>`
  )
}

async function renderPdf(frame: Frame): Promise<Buffer> {
  const pdf = await renderer.withPage(
    'rendering the frame',
    RENDER_TIMEOUT_MS,
    async (page) => {
      await loadFrameInto(page, { ...frame, html: printShell(frame) })
      const width = Math.max(1, Math.round(frame.width))
      const height = Math.max(1, Math.round(frame.height))
      await page.setViewport({ width, height, deviceScaleFactor: 1 })
      await page.emulateMediaType('screen')
      await settleFonts(page.mainFrame().childFrames()[0] ?? page.mainFrame())
      await page.evaluate(async () => {
        const deadline = performance.now() + 3000
        for (let round = 0; round < 30; round++) {
          const frame = document.querySelector('iframe')
          const doc = frame && frame.contentDocument
          if (!doc) return
          doc.documentElement.getBoundingClientRect()
          if (
            doc.readyState === 'complete' &&
            doc.fonts.status === 'loaded' &&
            doc.fonts.check('700 20px Geist') &&
            doc.fonts.check('400 20px Geist') &&
            doc.fonts.check('600 20px Geist')
          )
            return
          if (doc.fonts.status !== 'loaded') await doc.fonts.ready
          if (performance.now() > deadline) return
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      })
      return page.pdf({
        width: `${width}px`,
        height: `${height}px`,
        scale: 1,
        margin: { top: 0, right: 0, bottom: 0, left: 0 },
        printBackground: true,
        preferCSSPageSize: false,
        pageRanges: '1',
        timeout: 30_000,
      })
    },
    { priority: 'background' },
  )
  return Buffer.from(pdf)
}

async function motionFrames(): Promise<{ frames: string[]; bytes: number }> {
  const loaded = await renderer.openPage({ priority: 'background', leaseMs: 60_000 })
  try {
    const { page } = loaded
    await guardPublicPageRequests(page, { allowUrl: (url) => FONT_ORIGINS.has(url.origin) })
    await page.setViewport({ width: 640, height: 360, deviceScaleFactor: 1 })
    await page.setContent(motion, { waitUntil: 'load', timeout: 8000 })
    const frames: string[] = []
    let bytes = 0
    for (let i = 0; i < MOTION_FRAMES; i++) {
      const dataUrl = await page.evaluate(
        (t: number) => (window as unknown as { __capture: (time: number) => string }).__capture(t),
        i / MOTION_FPS,
      )
      const data = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
      bytes += data.length
      frames.push(createHash('sha256').update(data).digest('hex'))
    }
    return { frames, bytes }
  } finally {
    await loaded.close()
  }
}

async function renderOp(op: string): Promise<{ body: Buffer; type: string }> {
  switch (op) {
    case 'thumbnail_jpeg':
      return {
        body: await renderFrameFrame(card, 1, { type: 'jpeg', quality: 90, settleEarly: true }),
        type: 'image/jpeg',
      }
    case 'screenshot_png':
      return { body: await renderFrameFrame(poster, 1, { type: 'png' }), type: 'image/png' }
    case 'image_png_2x':
      return { body: await renderFrameFrame(poster, 2, { type: 'png' }), type: 'image/png' }
    case 'pdf':
      return { body: await renderPdf(poster), type: 'application/pdf' }
    case 'motion_pngseq': {
      const { frames, bytes } = await motionFrames()
      const digest = createHash('sha256').update(frames.join('\n')).digest('hex')
      const summary = JSON.stringify({ frames: frames.length, bytes, digest, frame_hashes: frames })
      return { body: Buffer.from(summary), type: 'application/json' }
    }
    default:
      throw new Error(`unknown op: ${op}`)
  }
}

async function browserPid(): Promise<number | null> {
  if (renderer.status().state === null) return null
  const browser = await renderer.browser()
  return browser.process()?.pid ?? null
}

const server = http.createServer((req, res) => {
  void (async () => {
    const sendJson = (status: number, value: unknown) => {
      const payload = Buffer.from(JSON.stringify(value))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': payload.length })
      res.end(payload)
    }
    try {
      if (req.method === 'GET' && req.url === '/health') {
        sendJson(200, { ok: true, pid: process.pid, chrome: renderer.status().state !== null })
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { op?: string }
      if (req.method === 'POST' && req.url === '/ping') {
        sendJson(200, {})
        return
      }
      if (req.method === 'POST' && req.url === '/render' && body.op) {
        const rendered = await renderOp(body.op)
        const pid = await browserPid()
        res.writeHead(200, {
          'content-type': rendered.type,
          'content-length': rendered.body.length,
          ...(pid ? { 'x-browser-pid': String(pid) } : {}),
        })
        res.end(rendered.body)
        return
      }
      sendJson(404, { error: 'not found' })
    } catch (error) {
      sendJson(500, { error: error instanceof Error ? error.message : String(error) })
    }
  })()
})

const shutdown = async () => {
  await renderer.shutdown().catch(() => {})
  server.close()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (!address || typeof address === 'string') process.exit(1)
  process.stdout.write(`READY ${JSON.stringify({ port: address.port, pid: process.pid })}\n`)
})
